//! The recap a respawned CLI session reads before the next message
//! (`providers/claude/history-replay.ts`). Reads `messages` and
//! `active_branches`; writes nothing.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use topics_server_core::{rusqlite, Db, DbError};

use super::js::trim;

/// Turns replayed at most.
const REPLAY_TURN_CAP: usize = 20;
const CONTEXT_PREFIX: &str = "[Chat messages since your last reply";
const RESET_LINE: &str = "[The CLI session was reset and lost its memory. Recap of the conversation so far. Read it carefully, then respond to the new message that follows.]";

static MARKERS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    let space = "[\\t-\\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";
    [
        "\\{\\{BROWSER:[^\n\r\u{2028}\u{2029}]*?\\}\\}".to_owned(),
        format!("\\{{\\{{TOPIC_SWITCH:[0-9A-Za-z_-]+\\}}\\}}{space}*"),
        format!("\\{{\\{{TOPIC_NEW:[^}}]+\\}}\\}}{space}*"),
    ]
    .iter()
    .filter_map(|p| Regex::new(p).ok())
    .collect()
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplayTurn {
    /// `user` or `assistant`.
    pub role: String,
    pub content: String,
}

struct Row {
    id: String,
    role: String,
    content: Option<String>,
    parent_id: Option<String>,
    branch_index: Option<i64>,
}

/// The turns of the active branch of a chat, without the newest one (the message
/// about to be sent). No database: no turns.
pub fn load_active_branch_for_replay(db: Option<&Db>, session_key: &str) -> Result<Vec<ReplayTurn>, DbError> {
    let Some(db) = db else { return Ok(Vec::new()) };
    let key = session_key.to_owned();
    let answer = db.read_blocking(move |conn| active_branch(conn, &key));
    match answer {
        Err(DbError::Unavailable) => Ok(Vec::new()),
        other => other,
    }
}

fn active_branch(conn: &rusqlite::Connection, session_key: &str) -> rusqlite::Result<Vec<ReplayTurn>> {
    let mut query = conn.prepare(
        "SELECT id, role, content, parent_id, branch_index
       FROM messages
       WHERE session_key = ?1 AND COALESCE(partial,0) = 0",
    )?;
    let rows = query
        .query_map([session_key], |r| {
            Ok(Row { id: r.get(0)?, role: r.get(1)?, content: r.get(2)?, parent_id: r.get(3)?, branch_index: r.get(4)? })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut children: HashMap<&str, Vec<&Row>> = HashMap::new();
    for row in &rows {
        children.entry(row.parent_id.as_deref().unwrap_or("__root__")).or_default().push(row);
    }

    let mut active: Vec<&Row> = Vec::new();
    let mut seen = HashSet::new();
    let mut cursor = "__root__";
    while let Some(candidates) = children.get(cursor) {
        let chosen = if candidates.len() == 1 {
            candidates.first()
        } else {
            let target: i64 = conn
                .prepare("SELECT active_branch_index FROM active_branches WHERE parent_id = ?1 AND session_key = ?2")
                .and_then(|mut q| q.query_row([cursor, session_key], |r| r.get::<_, Option<i64>>(0)))
                .ok()
                .flatten()
                .unwrap_or(0);
            candidates.iter().find(|c| c.branch_index.unwrap_or(0) == target).or_else(|| candidates.first())
        };
        let Some(row) = chosen else { break };
        // A parent loop would never end.
        if !seen.insert(row.id.as_str()) {
            break;
        }
        active.push(row);
        cursor = &row.id;
    }

    // A message still in line (held, or carried by the turn that is opening) is
    // not history: it comes with its own words. The newest row is popped below.
    let waiting: HashSet<String> = conn
        .prepare("SELECT row_id FROM waiting_messages WHERE session_key = ?1 AND row_id IS NOT NULL")
        .and_then(|mut q| q.query_map([session_key], |r| r.get(0))?.collect())
        .unwrap_or_default();
    let newest = active.last().map(|row| row.id.as_str());
    active.retain(|row| Some(row.id.as_str()) == newest || !waiting.contains(&row.id));

    let mut turns: Vec<ReplayTurn> = active
        .into_iter()
        .filter(|r| r.role == "user" || r.role == "assistant")
        .filter(|r| !r.content.as_deref().unwrap_or("").starts_with(CONTEXT_PREFIX))
        .filter_map(|r| {
            let mut content = r.content.clone().unwrap_or_default();
            for marker in MARKERS.iter() {
                content = marker.replace_all(&content, "").into_owned();
            }
            let content = trim(&content).to_owned();
            (!content.is_empty()).then(|| ReplayTurn { role: r.role.clone(), content })
        })
        .collect();
    turns.pop();
    Ok(turns)
}

/// Whether the chat had messages before the one just appended.
pub fn has_prior_messages_in_db(db: Option<&Db>, session_key: &str) -> Result<bool, DbError> {
    let Some(db) = db else { return Ok(false) };
    let key = session_key.to_owned();
    let answer = db.read_blocking(move |conn| {
        conn.query_row(
            "SELECT COUNT(*) AS n FROM messages
       WHERE session_key = ?1 AND role IN ('user','assistant') AND COALESCE(partial,0) = 0",
            [key],
            |r| r.get::<_, i64>(0),
        )
    });
    match answer {
        Err(DbError::Unavailable) => Ok(false),
        other => other.map(|n| n > 1),
    }
}

/// The recap around the shared handoff (`providers/handoff.ts`).
pub fn render_recap_prologue(handoff: &str) -> String {
    [RESET_LINE, "", "<conversation_recap>", handoff, "</conversation_recap>", ""].join("\n")
}

pub fn render_replay_prologue(turns: &[ReplayTurn]) -> String {
    let skipped = turns.len().saturating_sub(REPLAY_TURN_CAP);
    let kept = &turns[skipped..];
    let mut lines: Vec<String> = [RESET_LINE, "", "<conversation_recap>"].map(str::to_owned).into();
    if skipped > 0 {
        lines.push(format!("_(Earlier {skipped} turns omitted; only the most recent {} are shown.)_", kept.len()));
        lines.push(String::new());
    }
    for turn in kept {
        let who = if turn.role == "user" { "**User:**" } else { "**Assistant:**" };
        lines.extend([who.to_owned(), turn.content.clone(), String::new()]);
    }
    lines.extend(["</conversation_recap>".to_owned(), String::new()]);
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers CHAT-QUEUE-10
    #[test]
    fn the_recap_leaves_out_a_message_still_in_line() {
        let db = rusqlite::Connection::open_in_memory().expect("memory");
        db.execute_batch(
            "CREATE TABLE messages (id TEXT, session_key TEXT, role TEXT, content TEXT, parent_id TEXT, branch_index INTEGER, partial INTEGER);
             CREATE TABLE active_branches (parent_id TEXT, session_key TEXT, active_branch_index INTEGER);
             CREATE TABLE waiting_messages (session_key TEXT, row_id TEXT);
             INSERT INTO messages VALUES ('a', 's', 'user', 'before', NULL, 0, 0), ('b', 's', 'assistant', 'noted', 'a', 0, 0),
                 ('c', 's', 'user', 'held', 'b', 0, 0), ('d', 's', 'user', 'asked', 'c', 0, 0);
             INSERT INTO waiting_messages VALUES ('s', 'c'), ('s', 'd');",
        )
        .expect("schema");
        let said = || active_branch(&db, "s").expect("rows").into_iter().map(|t| t.content).collect::<Vec<_>>();
        assert_eq!(said(), ["before", "noted"]);
        // Delivered, it is history; the newest row is the message being sent.
        db.execute("DELETE FROM waiting_messages WHERE row_id = 'c'", []).expect("delivered");
        assert_eq!(said(), ["before", "noted", "held"]);
    }
}
