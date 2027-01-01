//! `server/app-context/stream-registry.ts`: the streams in flight, in memory,
//! and what ending a turn writes.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use serde_json::{Map, Value};
use topics_server_core::outbound_confirm::expire_google_confirm;
use topics_server_core::rusqlite::types::Value as SqlValue;

use super::row::{self, text, truthy};
use super::{Thread, ThreadError};

const INTERRUPTED: &str = "Interrotto: il turno è terminato senza risultato"; // allow-italian: text Bun stores
const PERMISSION_LEFT: &str = "Interrotto: il turno è finito mentre il permesso era ancora a schermo. La decisione non avrebbe più raggiunto nessuno."; // allow-italian: text Bun stores
const QUESTION_LEFT: &str = "Interrotto: il turno è finito mentre la domanda era ancora a schermo. La risposta non avrebbe più raggiunto nessuno."; // allow-italian: text Bun stores

#[derive(Clone)]
pub struct ActiveStream {
    pub session_key: String,
    pub started_at: String,
    pub is_thinking: bool,
    pub last_activity: String,
    pub content: String,
    pub thinking: String,
    pub message_id: String,
    /// `abortController.abort()`.
    pub abort: Option<Arc<dyn Fn() + Send + Sync>>,
    pub survives_restart: bool,
    pub broker_keeps: bool,
    pub shadowed: Option<Box<ActiveStream>>,
    /// The wait on the provider, as the catch-up shows it.
    pub retry: Option<Value>,
    pub slow: bool,
    /// Opened by a machine wake: nobody is there to answer a question.
    pub unattended: bool,
    /// Tool calls whose question panel was left on screen.
    pub panels: HashSet<String>,
    /// Live output of the tools still running, by tool call id.
    pub live_tool_tails: HashMap<String, String>,
    /// On a re-adopted turn, the replay so far. Shared: every window that connects reads it,
    /// and a long turn holds megabytes.
    pub replayed_blocks: Option<Arc<Vec<Value>>>,
    /// What was said after `replayed_blocks` was taken, as blocks of its own: the timeline is
    /// handed over every few pieces, and a window that connects in between must miss none.
    pub replayed_tail: Vec<Value>,
}

#[derive(Debug, Clone, Default)]
pub struct EndStreamOpts {
    /// Ids of asks that outlive the turn on purpose (the plan approval).
    pub keep_awaiting: Vec<String>,
    pub closed_because: Option<String>,
    pub row_id: Option<String>,
    pub cancel_questions: bool,
}

#[derive(Default)]
pub struct StreamRegistry {
    active: HashMap<String, ActiveStream>,
}

enum Fix {
    Untouched,
    Ended,
    /// A question that stays on screen: rewritten, not announced.
    Detached,
}

impl StreamRegistry {
    #[allow(clippy::too_many_arguments)]
    pub fn start_stream(
        &mut self,
        thread: &Thread<'_>,
        session_key: &str,
        message_id: &str,
        abort: Option<Arc<dyn Fn() + Send + Sync>>,
        survives_restart: bool,
        broker_keeps: bool,
    ) {
        let shadowed = self.active.remove(session_key).filter(|live| live.message_id != message_id).map(Box::new);
        let now = thread.now_iso();
        self.active.insert(
            session_key.to_string(),
            ActiveStream {
                session_key: session_key.to_string(),
                started_at: now.clone(),
                is_thinking: false,
                last_activity: now,
                content: String::new(),
                thinking: String::new(),
                message_id: message_id.to_string(),
                abort,
                survives_restart,
                broker_keeps,
                shadowed,
                retry: None,
                slow: false,
                unattended: false,
                panels: HashSet::new(),
                live_tool_tails: HashMap::new(),
                replayed_blocks: None,
                replayed_tail: Vec::new(),
            },
        );
        thread.ports.set_route_turn(session_key, true);
    }

    pub fn update_stream_activity(&mut self, now_ms: i64, session_key: &str, is_thinking: Option<bool>) {
        if let Some(stream) = self.active.get_mut(session_key) {
            stream.last_activity = crate::jsx::iso_time(now_ms);
            if let Some(thinking) = is_thinking {
                stream.is_thinking = thinking;
            }
        }
    }

    pub fn update_stream_content(&mut self, now_ms: i64, session_key: &str, content: &str, thinking: &str) {
        if let Some(stream) = self.active.get_mut(session_key) {
            if stream.replayed_blocks.is_some() {
                for (kind, before, after) in [("thinking", &stream.thinking, thinking), ("text", &stream.content, content)] {
                    let Some(new) = after.strip_prefix(before.as_str()).filter(|new| !new.is_empty()) else { continue };
                    match stream.replayed_tail.last_mut().filter(|b| b["kind"] == kind).map(|b| &mut b["text"]) {
                        Some(Value::String(said)) => said.push_str(new),
                        _ => stream.replayed_tail.push(serde_json::json!({ "kind": kind, "text": new })),
                    }
                }
            }
            stream.content = content.to_string();
            stream.thinking = thinking.to_string();
            stream.last_activity = crate::jsx::iso_time(now_ms);
        }
    }

    /// `(content, thinking, messageId)`.
    pub fn stream_content(&self, session_key: &str) -> Option<(&str, &str, &str)> {
        self.active.get(session_key).map(|s| (s.content.as_str(), s.thinking.as_str(), s.message_id.as_str()))
    }

    /// The sessions with a turn in flight.
    pub fn session_keys(&self) -> Vec<String> {
        self.active.keys().cloned().collect()
    }

    /// The turn in flight, for as long as its entry exists: no clock here.
    pub fn is_streaming(&self, session_key: &str) -> Option<&ActiveStream> {
        self.active.get(session_key)
    }

    /// The entry of the session, for what only lives in memory.
    pub fn entry_mut(&mut self, session_key: &str) -> Option<&mut ActiveStream> {
        self.active.get_mut(session_key)
    }

    /// The entry writing `row_id`: the session's, or one it shadows.
    pub fn of_row(&self, session_key: &str, row_id: &str) -> Option<&ActiveStream> {
        let mut entry = self.active.get(session_key);
        while let Some(stream) = entry.filter(|s| s.message_id != row_id) {
            entry = stream.shadowed.as_deref();
        }
        entry
    }

    /// Every stream in flight.
    pub fn all(&self) -> Vec<ActiveStream> {
        self.active.values().cloned().collect()
    }

    /// Forgets an entry whose row is closed already: nothing is written.
    pub fn forget(&mut self, session_key: &str) {
        self.active.remove(session_key);
    }

    /// Ends a stream and returns the tool calls it interrupted. A question stays
    /// open unless the person stopped it; a permission does not. The end is not
    /// announced here: the caller holds the registry. See [`Ended::announce`].
    pub fn end_stream(&mut self, thread: &Thread<'_>, session_key: &str, opts: &EndStreamOpts) -> Ended {
        let row_id = opts.row_id.as_deref().filter(|id| !id.is_empty());
        if let (Some(row_id), Some(top)) = (row_id, self.active.get_mut(session_key)) {
            if top.message_id != row_id {
                if top.shadowed.as_ref().is_some_and(|s| s.message_id == row_id) {
                    top.shadowed = None;
                }
                return Ended { interrupted: Vec::new(), over: false };
            }
        }
        let stream = self.active.remove(session_key);
        let mut interrupted = Vec::new();
        if let Some(stream) = stream.as_ref().filter(|s| !s.message_id.is_empty()) {
            if let Err(error) = close_tool_calls(thread, session_key, &stream.message_id, opts, &mut interrupted) {
                eprintln!("[Turn] closing the interrupted tool calls of {session_key} failed: {error}");
            }
        }
        if stream.is_some() && !opts.keep_awaiting.is_empty() {
            thread.ports.note_turn_awaits_human(session_key);
        }
        if let Some(shadowed) = stream.and_then(|s| s.shadowed) {
            self.active.insert(session_key.to_string(), *shadowed);
        }
        thread.ports.set_route_turn(session_key, self.active.contains_key(session_key));
        thread.ports.close_watches_of_session(session_key);
        Ended { interrupted, over: true }
    }
}

/// What [`StreamRegistry::end_stream`] leaves to do once the registry is free.
#[must_use = "the end of the turn is still to be announced"]
pub struct Ended {
    interrupted: Vec<Value>,
    /// False when the row was a shadowed one: the turn goes on.
    over: bool,
}

impl Ended {
    /// Says that the turn is over and returns the tool calls it interrupted.
    /// Never with the registry held: a listener may ask for it, or for a lock
    /// whose holder is asking for it.
    pub fn announce(self, ports: &dyn crate::ports::ThreadPorts, session_key: &str) -> Vec<Value> {
        if self.over {
            ports.announce_turn_ended(session_key);
        }
        self.interrupted
    }
}

fn close_tool_calls(
    thread: &Thread<'_>,
    session_key: &str,
    message_id: &str,
    opts: &EndStreamOpts,
    interrupted: &mut Vec<Value>,
) -> Result<(), ThreadError> {
    let found = row::first(thread.db, "SELECT tool_calls, blocks FROM messages WHERE id = ?", &[text(message_id)])?;
    let Some(r) = found else { return Ok(()) };
    let ports = thread.ports;
    let ended_at = ports.now_ms();
    let keep: HashSet<&str> = opts.keep_awaiting.iter().map(String::as_str).collect();
    let because = opts.closed_because.as_deref();

    let fix = |tc: &mut Value| -> Fix {
        let Some(tc) = tc.as_object_mut() else { return Fix::Untouched };
        let status = tc.get("status").and_then(Value::as_str).unwrap_or_default().to_string();
        let end = |tc: &mut Map<String, Value>, sentence: &str| {
            tc.insert("status".into(), "error".into());
            if tc.get("endedAt").is_none_or(Value::is_null) {
                tc.insert("endedAt".into(), ended_at.into());
            }
            if !truthy(tc.get("error")) {
                tc.insert("error".into(), because.unwrap_or(sentence).into());
            }
        };
        match status.as_str() {
            "running" | "pending" => {
                end(tc, INTERRUPTED);
                Fix::Ended
            }
            "waiting_for_input" | "awaiting_permission" => {
                if tc.get("id").and_then(Value::as_str).is_some_and(|id| keep.contains(id)) {
                    return Fix::Untouched;
                }
                // A Google confirmation dies with its turn: nothing can execute a late yes.
                if expire_google_confirm(tc, ended_at) {
                    ports.release_human_hold(session_key, "the turn holding the confirmation has ended");
                    return Fix::Ended;
                }
                let permission = status == "awaiting_permission";
                if !permission && !opts.cancel_questions {
                    ports.release_human_hold(session_key, "the turn that asked has ended; the question stays open");
                    if tc.get("askerGone") == Some(&Value::Bool(true)) {
                        return Fix::Untouched;
                    }
                    tc.insert("askerGone".into(), true.into());
                    return Fix::Detached;
                }
                if !permission {
                    tc.insert("askEnded".into(), "cancelled".into());
                }
                end(tc, if permission { PERMISSION_LEFT } else { QUESTION_LEFT });
                ports.release_human_hold(session_key, "il turno è terminato mentre il pannello era a schermo"); // allow-italian: text Bun passes
                Fix::Ended
            }
            _ => Fix::Untouched,
        }
    };

    let parse = |column: &SqlValue| -> Result<Value, ThreadError> {
        let decoded = ports.decode_col(column).unwrap_or_else(|| "null".into());
        serde_json::from_str(&decoded).map_err(|e| ThreadError::Type(format!("JSON Parse error: {e}")))
    };
    // What `for (const x of parsed)` accepts: a string yields characters nothing matches.
    let iterable = |value: &Value| -> Result<(), ThreadError> {
        if value.is_array() || value.is_string() {
            Ok(())
        } else {
            Err(ThreadError::Type("value is not iterable".into()))
        }
    };
    let column = |name: &str| r.get(name).cloned().unwrap_or(SqlValue::Null);
    let encoded = |json: Option<String>| ports.encode_col(&json.unwrap_or_else(|| "null".into()));

    let (mut calls_column, mut blocks_column) = (column("tool_calls"), column("blocks"));
    let mut changed = false;
    if r.truthy("tool_calls") {
        let mut calls = parse(&calls_column)?;
        iterable(&calls)?;
        let mut touched = false;
        for tc in calls.as_array_mut().into_iter().flatten() {
            match fix(tc) {
                Fix::Untouched => continue,
                Fix::Ended => interrupted.push(tc.clone()),
                Fix::Detached => {}
            }
            touched = true;
        }
        if touched {
            calls_column = encoded(ports.tool_calls_for_disk(Some(&ports.redact_deep(calls))));
            changed = true;
        }
    }
    if r.truthy("blocks") {
        let mut blocks = parse(&blocks_column)?;
        iterable(&blocks)?;
        let mut touched = false;
        let mut announced: HashSet<String> =
            interrupted.iter().map(|tc| tc.get("id").map(Value::to_string).unwrap_or_default()).collect();
        for block in blocks.as_array_mut().into_iter().flatten() {
            if block["kind"] != "tool" {
                continue;
            }
            let Some(tc) = block.get_mut("toolCall") else { continue };
            match fix(tc) {
                Fix::Untouched => continue,
                Fix::Ended => {
                    if announced.insert(tc.get("id").map(Value::to_string).unwrap_or_default()) {
                        interrupted.push(tc.clone());
                    }
                }
                Fix::Detached => {}
            }
            touched = true;
        }
        if touched {
            blocks_column = encoded(ports.blocks_for_disk(&ports.redact_deep(blocks)));
            changed = true;
        }
    }
    // Both copies on the row: this is the last write of the turn, so the duplicate goes.
    if r.truthy("blocks") && r.truthy("tool_calls") {
        calls_column = text("[]");
        changed = true;
    }
    if changed {
        row::run(
            thread.db,
            "UPDATE messages SET tool_calls = ?, blocks = ? WHERE id = ?",
            &[calls_column, blocks_column, text(message_id)],
        )?;
    }
    Ok(())
}
