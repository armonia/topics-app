//! `server/lib/owed-answers.ts`: the index of the answers still owed to the
//! model. `owed_answers` is this module's table; reading a message row back is
//! the chat's job ([`super::ports::AnswerRows`]).

use serde_json::Value;
use topics_server_core::rusqlite::{self, params, types::Value as Sql, Connection};

use super::ports::AnswerRows;

pub const OWNED_TABLE: &str = "owed_answers";

pub fn mark_answer_owed(db: &Connection, tool_call_id: &str, session_key: &str, row_id: &str, created_at: i64) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO owed_answers (session_key, tool_call_id, row_id, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(session_key, tool_call_id) DO UPDATE SET row_id = excluded.row_id",
        params![session_key, tool_call_id, row_id, created_at],
    )
    .map(|_| ())
}

pub fn mark_answer_not_owed(db: &Connection, session_key: &str, tool_call_id: &str) -> rusqlite::Result<()> {
    db.execute("DELETE FROM owed_answers WHERE session_key = ? AND tool_call_id = ?", params![session_key, tool_call_id]).map(|_| ())
}

/// Oldest first. An entry whose row no longer owes it is dropped; one that
/// cannot be read is logged and kept.
pub fn load_owed_answers(db: &Connection, rows: &dyn AnswerRows) -> rusqlite::Result<Vec<Value>> {
    let entries = {
        let mut query = db.prepare(
            "SELECT o.tool_call_id, o.session_key, o.row_id, m.tool_calls, m.blocks
       FROM owed_answers o LEFT JOIN messages m ON m.id = o.row_id
      ORDER BY o.created_at, o.rowid",
        )?;
        let found = query.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, Sql>(3)?, r.get::<_, Sql>(4)?))
        })?;
        found.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut owed = Vec::new();
    let mut gone = Vec::new();
    for (tool_call_id, session_key, row_id, tool_calls, blocks) in entries {
        match rows.owed_from_row(&tool_call_id, &session_key, &row_id, &tool_calls, &blocks) {
            Ok(Some(answer)) => owed.push(answer),
            Ok(None) => gone.push((session_key, tool_call_id)),
            Err(error) => eprintln!("[boot] owed answer {session_key} {tool_call_id} unreadable, kept in the index: {error}"),
        }
    }
    for (session_key, tool_call_id) in &gone {
        mark_answer_not_owed(db, session_key, tool_call_id)?;
    }
    if !gone.is_empty() {
        eprintln!("[boot] {} owed answer(s) whose row no longer owes them dropped from the index", gone.len());
    }
    Ok(owed)
}
