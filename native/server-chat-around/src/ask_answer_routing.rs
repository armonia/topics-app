//! Where an answer to a question must go (`server/lib/ask-answer-routing.ts`).
//! Rows arrive with their columns already decoded and newest first.

use std::collections::HashMap;

use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::rusqlite::{params_from_iter, Connection};

use crate::ports::{decode_column, RowCodec};

/// One stored message: the two columns a tool lookup reads, decoded.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AskRow {
    pub id: Option<String>,
    pub tool_calls: Option<String>,
    pub blocks: Option<String>,
}

impl AskRow {
    fn haystack(&self) -> String {
        format!("{}{}", self.tool_calls.as_deref().unwrap_or(""), self.blocks.as_deref().unwrap_or(""))
    }

    fn asks(&self, tool_call_id: &str) -> bool {
        let haystack = self.haystack();
        haystack.contains(tool_call_id) && haystack.contains("ask_user_question")
    }
}

/// Does one of these rows carry this question?
pub fn rows_carry_ask(rows: &[AskRow], tool_call_id: &str) -> bool {
    rows.iter().any(|r| r.asks(tool_call_id))
}

/// The id of the row that carries this question.
pub fn row_carrying_ask<'a>(rows: &'a [AskRow], tool_call_id: &str) -> Option<&'a str> {
    rows.iter().find(|r| r.asks(tool_call_id))?.id.as_deref()
}

/// The id of the row that carries this tool call, whatever the tool.
pub fn row_carrying_tool<'a>(rows: &'a [AskRow], tool_call_id: &str) -> Option<&'a str> {
    if tool_call_id.is_empty() {
        return None;
    }
    rows.iter().find(|r| r.haystack().contains(tool_call_id))?.id.as_deref()
}

/// The session's last rows on the active branch, newest first. `active_ids` is
/// the active thread, oldest first; `limit` is 20 in Bun.
pub fn recent_active_rows(db: &Connection, codec: &dyn RowCodec, active_ids: &[String], limit: usize) -> topics_server_core::rusqlite::Result<Vec<AskRow>> {
    // `slice(-0)` is the whole array.
    let from = if limit == 0 { 0 } else { active_ids.len().saturating_sub(limit) };
    let ids: Vec<&String> = active_ids.iter().skip(from).rev().collect();
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let marks = vec!["?"; ids.len()].join(",");
    let mut statement = db.prepare(&format!("SELECT id, tool_calls, blocks FROM messages WHERE id IN ({marks})"))?;
    let mut by_id = HashMap::new();
    let mut rows = statement.query(params_from_iter(ids.iter()))?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let found = AskRow {
            id: Some(id.clone()),
            tool_calls: decode_column(codec, &row.get::<_, Sql>(1)?).unwrap_or(None),
            blocks: decode_column(codec, &row.get::<_, Sql>(2)?).unwrap_or(None),
        };
        by_id.insert(id, found);
    }
    Ok(ids.iter().filter_map(|id| by_id.get(*id).cloned()).collect())
}
