//! `server/services/finished-session-archive.ts`: a chat that said it is done,
//! and has been quiet since, gets archived. Whether it said so, and whether
//! anything is still pending, is its close verdict (`close_state`).

use std::collections::HashSet;

use serde_json::Value;
use topics_server_core::rusqlite::{self, Connection};

use super::util::{is_js_space, js_trim, parse_iso_ms};
use crate::ports::ToolDetails;

/// How long a finished chat must sit untouched.
pub const FINISHED_IDLE_MS: i64 = 30 * 60_000;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishedCandidate {
    pub topic_id: String,
    pub session_key: String,
    pub last_text: String,
    pub last_at: String,
}

/// The topics to archive now: the last word is an assistant one, the verdict
/// lets the automatic archive take the chat, and it is old enough.
pub fn pick_finished(candidates: &[FinishedCandidate], archivable: &HashSet<String>, now: i64, idle_ms: i64) -> Vec<String> {
    candidates
        .iter()
        .filter(|c| parse_iso_ms(c.last_at.trim_matches(is_js_space)).is_some_and(|at| now - at >= idle_ms))
        .filter(|c| !js_trim(&c.last_text).is_empty() && archivable.contains(&c.topic_id))
        .map(|c| c.topic_id.clone())
        .collect()
}

/// Open topics whose last message (by sort order, then time) is an assistant one,
/// the card's service line aside.
pub const LAST_ASSISTANT_SQL: &str = "SELECT t.id AS topicId, t.session_key AS sessionKey, m.content AS lastText, m.timestamp AS lastAt
       FROM topics t JOIN messages m ON m.rowid = (
              SELECT n.rowid FROM messages n WHERE n.session_key = t.session_key
                 AND n.sort_order = (SELECT x.sort_order FROM messages x WHERE x.session_key = t.session_key
                       AND (typeof(x.blocks) = 'text' AND x.blocks LIKE '%\"kind\":\"card-born\"%') IS NOT TRUE ORDER BY x.sort_order DESC LIMIT 1)
                 AND (typeof(n.blocks) = 'text' AND n.blocks LIKE '%\"kind\":\"card-born\"%') IS NOT TRUE
               ORDER BY n.timestamp IS NULL DESC, n.timestamp DESC, n.rowid DESC LIMIT 1)
      WHERE t.archived = 0 AND m.role = 'assistant'";

pub fn last_assistant_messages(db: &Connection) -> rusqlite::Result<Vec<FinishedCandidate>> {
    let mut query = db.prepare(LAST_ASSISTANT_SQL)?;
    let rows = query
        .query_map([], |r| {
            Ok(FinishedCandidate {
                topic_id: r.get(0)?,
                session_key: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                last_text: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                last_at: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
            })
        })?
        .collect();
    rows
}

/// The sessions a person brought back from the archive and that have not been
/// answered since: the sweep leaves them open.
pub fn reopened_and_not_answered_since(db: &Connection) -> rusqlite::Result<HashSet<String>> {
    let mut query = db.prepare(
        "SELECT t.session_key FROM topics t JOIN topic_reopens r ON r.topic_id = t.id
          WHERE t.archived = 0 AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_key = t.session_key
                AND m.role = 'assistant' AND julianday(m.timestamp) > julianday(r.reopened_at))",
    )?;
    let rows = query.query_map([], |r| Ok(r.get::<_, Option<String>>(0)?.unwrap_or_default()))?.collect();
    rows
}

/// What the server knows of a session's live work, one probe per source.
pub trait LiveProbes {
    fn turn_running(&self, session_key: &str) -> bool;
    fn cli_background(&self, session_key: &str) -> bool;
    fn child_agent(&self, session_key: &str) -> bool;
    fn command_running(&self, session_key: &str) -> bool;
    fn open_todos(&self, session_key: &str) -> bool;
}

pub fn session_is_live(probes: &dyn LiveProbes, session_key: &str) -> bool {
    probes.turn_running(session_key)
        || probes.cli_background(session_key)
        || probes.child_agent(session_key)
        || probes.command_running(session_key)
        || probes.open_todos(session_key)
}

fn is_todo_write(name: &str) -> bool {
    name.eq_ignore_ascii_case("todowrite") || name.eq_ignore_ascii_case("todo_write")
}

/// The session's latest whole todo list has an item not completed.
pub fn has_open_todos(db: &Connection, session_key: &str, details: &dyn ToolDetails) -> rusqlite::Result<bool> {
    let mut query = db.prepare(
        "SELECT tool_calls FROM messages WHERE session_key = ? AND tool_calls IS NOT NULL
            AND (lower(tool_calls) LIKE '%\"name\":\"todowrite\"%' OR lower(tool_calls) LIKE '%\"name\":\"todo_write\"%')
          ORDER BY sort_order DESC, rowid DESC LIMIT 1",
    )?;
    let rows: Vec<Vec<u8>> = query
        .query_map([session_key], |r| Ok(r.get_ref(0)?.as_bytes().map(<[u8]>::to_vec).unwrap_or_default()))?
        .collect::<rusqlite::Result<_>>()?;
    let Some(text) = rows.first() else { return Ok(false) };
    let calls: Vec<Value> = serde_json::from_slice(text).unwrap_or_default();
    let Some((name, call)) = calls
        .iter()
        .filter_map(|c| Some((c.get("name").and_then(Value::as_str).filter(|n| is_todo_write(n))?, c)))
        .next_back()
    else {
        return Ok(false);
    };
    let detail = details.derive_tool_detail(name, call.get("args"));
    Ok(detail.get("type").and_then(Value::as_str) == Some("todo")
        && detail
            .get("items")
            .and_then(Value::as_array)
            .is_some_and(|items| items.iter().any(|i| i.get("status").and_then(Value::as_str) != Some("completed"))))
}

/// One pass; returns the ids archived. A failure on one topic never stops the
/// others. No phrases (`off`) switches the whole sweep off, declared chats included.
pub fn sweep_finished_sessions(
    db: &Connection,
    phrases: &[String],
    archivable: &HashSet<String>,
    now: i64,
    is_live: &dyn Fn(&str) -> bool,
    // A chat a person has on screen: nothing closes under their eyes, the next pass tries again.
    is_watched: &dyn Fn(&str) -> bool,
    archive: &dyn Fn(&str) -> Result<(), String>,
    log: &dyn Fn(String),
) -> rusqlite::Result<Vec<String>> {
    if phrases.is_empty() {
        return Ok(Vec::new());
    }
    let candidates = last_assistant_messages(db)?;
    let picked: HashSet<String> = pick_finished(&candidates, archivable, now, FINISHED_IDLE_MS).into_iter().collect();
    let ids: Vec<&String> = candidates.iter().filter(|c| picked.contains(&c.topic_id) && !is_live(&c.session_key) && !is_watched(&c.topic_id)).map(|c| &c.topic_id).collect();
    let mut done = Vec::new();
    for id in ids {
        match archive(id) {
            Ok(()) => done.push(id.clone()),
            Err(error) => log(format!("[finished-session] archive {id} failed: {error}")),
        }
    }
    Ok(done)
}
