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
use topics_server_shared::server::wake_adoption::{launched_since_retired, WakeLaunch};

use super::resume::{open_connection, Resume};
use super::turns::Headless;
use super::stale;
use crate::wire::chat_api::post_closed_work;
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
    ClaudeCode { mid_turn: bool },
}

/// The chats of the cards at work: the dispatcher reattaches those.
fn card_sessions(db: &Connection) -> rusqlite::Result<HashSet<String>> {
    let mut statement = db.prepare("SELECT assigned_topic_id FROM tasks WHERE status = 'in_progress' AND assigned_topic_id IS NOT NULL")?;
    let keys = statement.query_map([], |r| r.get::<_, String>(0))?.map(|id| id.map(|id| format!("topic:{}", id.chars().take(8).collect::<String>()))).collect();
    keys
}

/// `chatTakesTurns` (`server/lib/wake-adoption.ts`).
fn takes_turns(db: &Connection, session_key: &str) -> bool {
    let topic = db.query_row("SELECT id, COALESCE(archived, 0) FROM topics WHERE session_key = ?", [session_key], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? != 0))).optional();
    let Ok(Some((topic_id, archived))) = topic else { return false };
    if !archived {
        return true;
    }
    let asked = db.query_row("SELECT timestamp FROM messages WHERE session_key = ? AND role = 'user' ORDER BY rowid DESC LIMIT 1", [session_key], |r| r.get::<_, String>(0));
    asked.is_ok_and(|at| launched_since_retired(db, &topic_id, session_key, Some(&WakeLaunch::StartedAt { started_at: at })))
}

/// Those of `found` this server picks up. A native turn of a chat that takes no
/// turns any more is ended: left behind, a later turn of the same key took its
/// store for its own.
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
        .filter(|s| {
            let takes = takes_turns(db, &s.session_key);
            if !takes {
                // A command line with a row still open is left for its turn to end.
                let broker_id = match &s.kind {
                    Kind::Native { broker_id } => Some(broker_id),
                    Kind::ClaudeCode { mid_turn: false } => Some(&s.session_key),
                    Kind::ClaudeCode { mid_turn: true } => None,
                };
                if let Some(broker_id) = broker_id {
                    eprintln!("[chat-reattach] ending {}: its chat takes no turns", s.session_key);
                    broker.kill_session(broker_id);
                }
            }
            takes
        })
        .collect()
}

/// Ends the command line of a session with no turn in flight, telling first what
/// it had left running. One that a new message already took over stays.
fn end_idle(resume: &Arc<Resume>, session: &str) {
    let app = resume.app();
    if let Some(provider) = app.services.find::<Registry>().and_then(|r| r.try_get(Some("claude-code"))) {
        if provider.is_turn_process_alive(session) == Some(true) || provider.owns_session(session) == Some(true) {
            return;
        }
    }
    let silent = app.services.find::<ClaudeCodeEngine>().and_then(|e| e.get()).map(|e| e.take_silent_background(session)).unwrap_or_default();
    let topic = open_connection(app).ok().and_then(|db| db.query_row("SELECT id FROM topics WHERE session_key = ?", [session], |r| r.get::<_, String>(0)).optional().ok().flatten());
    if let (Some(topic_id), false) = (topic, silent.is_empty()) {
        let closed: Vec<_> = silent.into_iter().map(|w| (w.tasks, w.why, w.cron)).collect();
        let _runtime = resume.handle().enter();
        post_closed_work(app, session, &topic_id, &closed);
    }
    if let Some(broker) = app.services.find::<AiBridgeClient>() {
        eprintln!("[chat-reattach] ending idle broker session {session}");
        broker.kill_session(session);
    }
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
        Kind::ClaudeCode { mid_turn } => {
            // No half-written row and no open turn in the store: nothing to adopt.
            // An unreadable store is not the proof of it.
            if !mid_turn {
                // Asked again when the broker cannot tell: nothing else comes back to it.
                let mut said = open(true);
                for _ in 0..PROBE_RETRIES {
                    if matches!(said, Some(BrokerTurnState::Open | BrokerTurnState::Idle)) {
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_secs(1));
                    said = open(true);
                }
                match said {
                    Some(BrokerTurnState::Open) => {}
                    Some(BrokerTurnState::Idle) => return end_idle(resume, session),
                    _ => {
                        eprintln!("[chat-reattach] leaving {session} alone: the broker could not tell whether a turn is in flight");
                        return;
                    }
                }
            }
            "claude-code"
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
