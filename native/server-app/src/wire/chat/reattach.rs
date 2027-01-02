//! The turns that outlived a restart, picked up again:
//! `reattachSurvivingChatTurns` of `server/boot/reattach.ts`.
//!
//! The boot sweep chooses them from what the ai-bridge holds and keeps their
//! boot hold; each is then followed to the end of its turn.

use std::collections::HashSet;
use std::sync::Arc;

use topics_server_chat::api::run_headless_reattach;
use topics_server_chat::turn::headless_turns::HeadlessOptions;
use topics_server_claude_code::bridge::client::AiBridgeClient;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_providers::api::BrokerTurnState;
use topics_server_providers::registry::Registry;
use topics_server_shared::server::wake_adoption::chat_takes_turns;

use super::resume::Resume;
use super::turns::Headless;
use super::stale;
use crate::wire::claude_code::ClaudeCodeEngine;

const LEG_TIMEOUT_MS: i64 = 30 * 60_000;
const PROBE_RETRIES: u32 = 10;

pub(super) struct Survivor {
    pub session_key: String,
    pub kind: Kind,
}

pub(super) enum Kind {
    /// The turn has a process of its own, alive or ended with its journal unread.
    Native { broker_id: String },
    /// A command line the broker still runs. `mid_turn`: it had a half-written row.
    /// `closed`: why its chat takes no turns any more, if so.
    ClaudeCode { mid_turn: bool, closed: Option<&'static str> },
}

/// The chats of the cards at work: the dispatcher reattaches those.
fn card_sessions(db: &Connection) -> rusqlite::Result<HashSet<String>> {
    let mut statement = db.prepare("SELECT assigned_topic_id FROM tasks WHERE status = 'in_progress' AND assigned_topic_id IS NOT NULL")?;
    let keys = statement.query_map([], |r| r.get::<_, String>(0))?.map(|id| id.map(|id| format!("topic:{}", id.chars().take(8).collect::<String>()))).collect();
    keys
}

/// Why the chat of a session takes no turns any more (`chatTakesTurns`), `None` when it does.
pub(crate) fn closed_chat(db: &Connection, session_key: &str) -> Option<&'static str> {
    let topic = db.query_row("SELECT id, COALESCE(archived, 0) FROM topics WHERE session_key = ?", [session_key], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? != 0))).optional();
    let Ok(Some((topic_id, archived))) = topic else { return Some("topic gone") };
    (!chat_takes_turns(db, Some(&topic_id), archived, session_key)).then_some("archived topic")
}

/// Those of `found` this server picks up. A native turn of a chat that takes no
/// turns any more is ended: left behind, a later turn of the same key took its
/// store for its own. A command line of such a chat is ended by `follow`, once
/// the providers are up.
pub(super) fn choose(db: &Connection, broker: &AiBridgeClient, found: Vec<Survivor>) -> Vec<Survivor> {
    if found.is_empty() {
        return found;
    }
    let cards = match card_sessions(db) {
        Ok(cards) => cards,
        Err(error) => {
            eprintln!("[chat-reattach] card sessions not read, nothing is picked up: {error}");
            return Vec::new();
        }
    };
    found
        .into_iter()
        .filter(|s| !cards.contains(&s.session_key))
        .filter_map(|mut s| {
            let why = closed_chat(db, &s.session_key);
            match &mut s.kind {
                Kind::ClaudeCode { closed, .. } => *closed = why,
                Kind::Native { broker_id } => {
                    if let Some(why) = why {
                        eprintln!("[chat-reattach] ending native turn {}: {why}", s.session_key);
                        broker.kill_session(broker_id);
                        return None;
                    }
                }
            }
            Some(s)
        })
        .collect()
}

/// Ends a command line with no turn to carry on. A send that raced in during the
/// boot owns its child, and work the last turn left running keeps it.
fn reap(resume: &Resume, session: &str, closed: Option<&str>) {
    let app = resume.app();
    // This thread has no runtime, and a kill that did not leave is sent again on one.
    let _inside = resume.handle().enter();
    if let Some(provider) = app.services.find::<Registry>().and_then(|r| r.try_get(Some("claude-code"))) {
        if provider.is_turn_process_alive(session) == Some(true) || (closed.is_none() && provider.owns_session(session) == Some(true)) {
            return;
        }
    }
    let Some(broker) = app.services.find::<AiBridgeClient>() else { return };
    eprintln!("[chat-reattach] reaping idle broker session {session} ({})", closed.unwrap_or("no in-flight turn"));
    let silent = app.services.find::<ClaudeCodeEngine>().and_then(|e| e.get()).map(|e| e.take_silent_background(session)).unwrap_or_default();
    if !silent.is_empty() {
        let topic = app.ctx.db.read_blocking(|db| db.query_row("SELECT id FROM topics WHERE session_key = ?", [session], |r| r.get::<_, String>(0)).optional());
        if let Ok(Some(topic_id)) = topic {
            let work: Vec<_> = silent.into_iter().map(|w| (w.tasks, w.why, w.cron)).collect();
            crate::wire::chat_api::post_closed_work(app, session, &topic_id, &work);
        }
    }
    broker.kill_session(session);
}

/// Follows one survivor to the end of its turn, on the calling thread (never a
/// runtime one). The boot hold is the caller's to release.
pub(super) fn follow(resume: &Arc<Resume>, survivor: &Survivor) {
    let session = survivor.session_key.as_str();
    let app = resume.app();
    let claude = || app.services.find::<Registry>().and_then(|r| r.try_get(Some("claude-code")));
    let open = |park: bool| claude().and_then(|p| resume.handle().block_on(p.broker_turn_state(session, park)));
    let provider = match survivor.kind {
        Kind::Native { .. } => "topics",
        Kind::ClaudeCode { closed: Some(why), .. } => return reap(resume, session, Some(why)),
        Kind::ClaudeCode { mid_turn, .. } => {
            // No half-written row does not prove there is no turn: a chat parked on
            // a question loses it, so the store is asked before ending anything.
            // Asked again when the broker cannot tell: nothing else comes back to it.
            let ask = || {
                let mut said = open(true);
                for _ in 0..PROBE_RETRIES {
                    if matches!(said, Some(BrokerTurnState::Open | BrokerTurnState::Idle)) {
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_secs(1));
                    said = open(true);
                }
                said
            };
            match if mid_turn { Some(BrokerTurnState::Open) } else { ask() } {
                Some(BrokerTurnState::Open) => "claude-code",
                Some(BrokerTurnState::Idle) => return reap(resume, session, None),
                Some(BrokerTurnState::Unknown) | None => {
                    return eprintln!("[chat-reattach] leaving {session} alone: the broker could not tell whether a turn is in flight");
                }
            }
        }
    };
    eprintln!("[chat-reattach] adopting the surviving turn of {session} ({provider})");
    let headless = app.services.get::<Headless>();
    let options = HeadlessOptions { timeout_ms: LEG_TIMEOUT_MS, idle_ms: None };
    match run_headless_reattach(&*headless, session, options, Some(provider), false) {
        Ok(end) if end["end"] != "end_turn" => eprintln!("[chat-reattach] {session}: {end}"),
        Ok(_) => {}
        Err(error) => eprintln!("[chat-reattach] {session} failed: {error}"),
    }
    // The leg of a command line is over, its turn may not be (a question on screen).
    if matches!(survivor.kind, Kind::ClaudeCode { .. }) {
        let said = match open(false) {
            Some(BrokerTurnState::Open) => Some("open"),
            Some(BrokerTurnState::Idle) => Some("idle"),
            Some(BrokerTurnState::Unknown) => Some("unknown"),
            None => None,
        };
        stale::end_reattach_leg(app, resume.handle(), session, said);
    }
}
