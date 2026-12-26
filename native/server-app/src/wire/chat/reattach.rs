//! `server/boot/reattach.ts`, the chat half: a turn that runs in a process of
//! its own outlives the server, and the next one follows it again. What the
//! broker holds without a turn is ended. The turns of cards in progress are the
//! dispatcher's.

use std::collections::HashSet;
use std::sync::Arc;

use topics_server_chat::api::run_headless_reattach;
use topics_server_chat::api::HeadlessOptions;
use topics_server_chat_around::utils::topics::topic_by_session_key;
use topics_server_claude_code::bridge::client::AiBridgeClient;
use topics_server_core::rusqlite::Connection;
use topics_server_native_agent::session::detached::{native_detached_enabled, session_key_of_broker_id};
use topics_server_providers::registry::Registry;
use topics_server_providers::BrokerTurnState;
use topics_server_shared::server::wake_adoption::chat_takes_turns;

use super::ports::Topics;
use super::resume::{list_broker_sessions, open_connection, Resume};
use super::state::lock;
use super::{stale, Headless};
use crate::wire::claude_code::ClaudeCodeEngine;

/// How long an adopted turn is followed.
const LEG_MS: i64 = 30 * 60_000;

/// Blocking: never on a runtime thread. An adopted session keeps its boot hold
/// until its leg ends; every other one is decided when this returns.
pub(super) fn reattach_surviving_turns(resume: &Arc<Resume>) {
    let mut adopted = HashSet::new();
    if let Err(error) = survivors(resume, &mut adopted) {
        eprintln!("[chat-reattach] the surviving turns are not judged: {error}");
    }
    let undecided: Vec<String> = lock(&resume.survivor_holds).iter().filter(|s| !adopted.contains(*s)).cloned().collect();
    for session in undecided {
        resume.release_survivor_hold(&session);
    }
}

/// Id and whether the chat takes turns, of the chat of a session.
fn chat_of(db: &Connection, session_key: &str) -> Option<(String, bool)> {
    let topic = topic_by_session_key(db, &Topics, session_key).ok().flatten()?;
    let id = topic["id"].as_str()?.to_string();
    let takes = chat_takes_turns(db, Some(&id), topic["archived"].as_bool().unwrap_or(false), session_key);
    Some((id, takes))
}

fn survivors(resume: &Arc<Resume>, adopted: &mut HashSet<String>) -> Result<(), String> {
    let (app, handle) = resume.app_handle();
    // No daemon: nothing survived.
    let Some(broker) = app.services.find::<AiBridgeClient>() else { return Ok(()) };
    let Some(sessions) = handle.block_on(list_broker_sessions(&broker)) else { return Ok(()) };
    let env: std::collections::BTreeMap<String, String> = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect();
    let native_on = native_detached_enabled(&env);
    let mid_turn = lock(&resume.mid_turn).clone();
    let ended_while_down = lock(&resume.ended_while_down).clone();
    let db = open_connection(app)?;
    let claimed: HashSet<String> = db
        .prepare("SELECT assigned_topic_id FROM tasks WHERE status = 'in_progress' AND assigned_topic_id IS NOT NULL")
        .and_then(|mut s| s.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("dispatcher claim query failed, nothing is reaped: {e}"))?
        .into_iter()
        .map(|id| format!("topic:{}", id.chars().take(8).collect::<String>()))
        .collect();

    // Native turns: one process per turn under `native:<session key>`.
    for s in &sessions {
        let Some(session) = session_key_of_broker_id(&s.id).map(str::to_string) else { continue };
        if !native_on || !(s.alive || (ended_while_down.contains(&session) && mid_turn.contains(&session))) || claimed.contains(&session) {
            continue;
        }
        let chat = chat_of(&db, &session);
        if !chat.as_ref().is_some_and(|c| c.1) {
            // A dead store too: a later turn of the same key would take it for its own.
            eprintln!("[chat-reattach] ending native turn {session}: {}", if chat.is_some() { "archived topic" } else { "topic gone" });
            broker.kill_session(&s.id);
            continue;
        }
        eprintln!("[chat-reattach] adopting native turn {session} ({})", if s.alive { "still running" } else { "ended while the server was down" });
        adopted.insert(session.clone());
        follow(resume, session, "topics");
    }

    // CLI sessions live under their session key.
    let provider = app.services.find::<Registry>().and_then(|r| r.try_get(Some("claude-code")));
    for s in sessions.iter().filter(|s| s.alive && s.id.starts_with("topic:") && !claimed.contains(&s.id)) {
        let session = s.id.clone();
        let chat = chat_of(&db, &session);
        let adoptable = chat.as_ref().is_some_and(|c| c.1);
        // No partial row does not prove there is no turn: a chat parked on a
        // question loses it. The broker's store is asked before ending anything.
        let mut says = BrokerTurnState::Unknown;
        if adoptable && !mid_turn.contains(&session) {
            says = provider.as_ref().and_then(|p| handle.block_on(p.broker_turn_state(&session, true))).unwrap_or(BrokerTurnState::Unknown);
            if says == BrokerTurnState::Unknown {
                eprintln!("[chat-reattach] leaving {session} alone: the broker could not tell whether a turn is in flight");
                continue;
            }
        }
        if adoptable && (mid_turn.contains(&session) || says == BrokerTurnState::Open) {
            eprintln!("[chat-reattach] adopting surviving mid-turn broker session {session}");
            adopted.insert(session.clone());
            follow(resume, session, "claude-code");
            continue;
        }
        if let Some(provider) = &provider {
            // A send that raced in during the boot owns the child, and work the
            // last turn left running keeps it.
            if provider.is_turn_process_alive(&session) == Some(true) || (adoptable && provider.owns_session(&session) == Some(true)) {
                continue;
            }
        }
        let why = match &chat {
            None => "topic gone",
            Some((_, false)) => "archived topic",
            Some(_) => "no in-flight turn",
        };
        eprintln!("[chat-reattach] reaping idle broker session {session} ({why})");
        let silent = app.services.find::<ClaudeCodeEngine>().and_then(|e| e.get()).map(|e| e.take_silent_background(&session)).unwrap_or_default();
        if let (Some((topic_id, _)), false) = (&chat, silent.is_empty()) {
            let closed: Vec<_> = silent.into_iter().map(|w| (w.tasks, w.why, w.cron)).collect();
            let _inside = handle.enter();
            crate::wire::chat_api::post_closed_work(app, &session, topic_id, &closed);
        }
        broker.kill_session(&session);
    }
    Ok(())
}

/// One adopted turn, followed to its end on a thread of its own.
fn follow(resume: &Arc<Resume>, session: String, provider: &'static str) {
    let resume = resume.clone();
    std::thread::spawn(move || {
        let (app, handle) = resume.app_handle();
        let options = HeadlessOptions { timeout_ms: LEG_MS, idle_ms: None };
        match run_headless_reattach(&*app.services.get::<Headless>(), &session, options, Some(provider), false) {
            Ok(end) if end["end"] != "end_turn" => eprintln!("[chat-reattach] {session}: {end}"),
            Ok(_) => {}
            Err(error) => eprintln!("[chat-reattach] {session} failed: {error}"),
        }
        resume.release_survivor_hold(&session);
        // The leg is over, the turn may not be: a CLI parked on a question
        // stays open for hours.
        if provider == "claude-code" {
            let says = app.services.find::<Registry>().and_then(|r| r.try_get(Some(provider))).and_then(|p| handle.block_on(p.broker_turn_state(&session, false)));
            let says = says.map(|s| match s {
                BrokerTurnState::Open => "open",
                BrokerTurnState::Idle => "idle",
                BrokerTurnState::Unknown => "unknown",
            });
            stale::close_reattach_leg(app, handle, &session, says);
        }
    });
}
