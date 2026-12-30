//! `server/lib/boot-partial-sweep.ts`: the chat is told when the restart reset
//! its half-written answer. Writes `messages`.

use std::collections::HashSet;
use std::sync::{Mutex, MutexGuard};

use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, Connection, OptionalExtension, Result};
use topics_server_core::write_transaction;

use super::{now_iso, uuid};

pub const RESTART_INTERRUPTED_MARKER: &str = "⚠️ Turno interrotto da un riavvio del server. Il messaggio che hai inviato e' ancora qui: premi Riprova per inviarlo di nuovo.";
pub const PARTIAL_SESSIONS_SQL: &str = "SELECT DISTINCT session_key AS sk FROM messages WHERE partial = 1";
const CLOSE_PARTIALS_SQL: &str = "UPDATE messages SET partial = 0, streamed_at = NULL, end_reason = 'cut-by-restart' WHERE session_key = ? AND partial = 1";

#[derive(Debug, Default, PartialEq)]
pub struct SweepResult {
    pub cleared: usize,
    pub kept: usize,
}

/// The chats whose partial row the boot sweep kept and nobody closed yet.
#[derive(Default)]
pub struct KeptPartials(Mutex<HashSet<String>>);

impl KeptPartials {
    fn set(&self) -> MutexGuard<'_, HashSet<String>> {
        self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Resets the partial rows of every chat whose child is gone. With an
    /// unconfirmed list nothing is reset: a turn that may be alive is kept.
    pub fn run_boot_partial_sweep(&self, db: &Connection, list_confirmed: bool, live: &HashSet<String>) -> Result<SweepResult> {
        let mut result = SweepResult::default();
        let sessions: Vec<String> = db.prepare(PARTIAL_SESSIONS_SQL)?.query_map([], |r| r.get(0))?.collect::<Result<_>>()?;
        for session in sessions {
            if !list_confirmed || live.contains(&session) {
                self.set().insert(session);
                result.kept += 1;
                continue;
            }
            let changed = db.execute(CLOSE_PARTIALS_SQL, [&session])?;
            result.cleared += changed;
            if changed > 0 {
                insert_restart_notification(db, &session, None)?;
            }
        }
        Ok(result)
    }

    /// A kept row is closed once the chat accepts a new turn. Returns the rows closed.
    pub fn close_kept_partials(&self, db: &Connection, session_key: &str) -> Result<usize> {
        if !self.set().remove(session_key) {
            return Ok(0);
        }
        db.execute(CLOSE_PARTIALS_SQL, [session_key])
    }
}

/// Writes the notice as the next row of the thread, with its verdict in
/// `blocks`. Returns the id of the row.
pub fn insert_restart_notification(db: &Connection, session_key: &str, text: Option<&str>) -> Result<String> {
    let text = text.unwrap_or(RESTART_INTERRUPTED_MARKER);
    insert_assistant_notice(db, session_key, text, &topics_server_core::js::stringify(&notice_blocks(text)))
}

/// Appends a whole answer the server wrote by itself. Returns the id of the row.
pub fn insert_assistant_notice(db: &Connection, session_key: &str, text: &str, blocks_json: &str) -> Result<String> {
    // The place and the row in one write: a message arriving in between would take the same place.
    write_transaction(db, || {
        let max: i64 = db.query_row("SELECT COALESCE(MAX(sort_order), -1) AS mo FROM messages WHERE session_key = ?", [session_key], |r| r.get(0))?;
        let parent: Option<String> = db
            .query_row("SELECT id FROM messages WHERE session_key = ? ORDER BY sort_order DESC, rowid DESC LIMIT 1", [session_key], |r| r.get(0))
            .optional()?;
        let id = uuid();
        db.execute(
            "INSERT INTO messages (id, session_key, role, content, blocks, partial, timestamp, sort_order, parent_id, branch_index)
         VALUES (?, ?, 'assistant', ?, ?, 0, ?, ?, ?, 0)",
            params![id, session_key, text, blocks_json, now_iso(), max + 1, parent],
        )?;
        Ok(id)
    })
}

fn notice_blocks(text: &str) -> Value {
    json!([{ "kind": "error", "text": text }])
}

/// The frame that shows a written notice to the windows open on its chat.
pub fn restart_notification_frame(topic_id: &str, session_key: &str, id: &str, text: &str, blocks: Option<Value>) -> Value {
    json!({
        "type": "message:new", "topicId": topic_id, "sessionKey": session_key, "role": "assistant",
        "messageId": id, "content": text, "preview": super::js_prefix(text, 100),
        "blocks": blocks.unwrap_or_else(|| notice_blocks(text)),
    })
}

/// The frame for rows that changed with no turn's frames to carry them.
pub fn thread_changed_frame(topic: &Value, session_key: &str) -> Value {
    let mut topic = topic.as_object().cloned().unwrap_or_default();
    // The open pane reconciles by the session key and drops a frame without one.
    topic.insert("sessionKey".into(), session_key.into());
    json!({ "type": "topic:updated", "topic": topic, "threadChanged": true })
}
