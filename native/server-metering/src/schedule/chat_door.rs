//! The chat door of the `agent` action over the tables a chat already lives in
//! (`agent-chat-door.ts`): no second record of a turn.

use std::sync::Arc;

use serde_json::Value;
use topics_server_core::rusqlite::{params, types::Value as Column, Connection};

use crate::schedule::ports::{ChatRuntime, ScheduleHost};
use crate::schedule::store::{one, Fail};
use crate::schedule::time::{js_trim, parse_date};

struct AssistantRow {
    end_reason: Option<String>,
    content: Column,
    blocks: Column,
    ts: Column,
}

/// An answer an outage cut: its turn is not over, the resume sweep owes it a copy.
fn is_cut(row: &AssistantRow) -> bool {
    matches!(row.end_reason.as_deref(), None | Some("cut-by-restart" | "closed-outside"))
}

pub struct ChatDoor {
    pub runtime: Arc<dyn ChatRuntime>,
    pub host: Arc<dyn ScheduleHost>,
}

impl ChatDoor {
    fn user_row(db: &Connection, session: &str, client_message_id: &str) -> Result<Option<(String, i64)>, Fail> {
        one(db, "SELECT id, rowid FROM messages WHERE session_key = ? AND client_message_id = ? AND role = 'user'", [session, client_message_id], |r| Ok((r.get(0)?, r.get(1)?)))
    }

    /// The row whose answer closes the turn: the last copy of the resume's chain.
    fn terminal_row(db: &Connection, session: &str, first: &(String, i64)) -> Result<i64, Fail> {
        let copy: Option<Option<String>> = one(db, "SELECT last_copy_id FROM resend_counts WHERE session_key = ? AND message_id = ?", [session, &first.0], |r| r.get(0))?;
        let Some(copy) = copy.flatten().filter(|c| !c.is_empty()) else { return Ok(first.1) };
        let row = one(db, "SELECT rowid FROM messages WHERE session_key = ? AND id = ?", [session, &copy], |r| r.get(0))?;
        Ok(row.unwrap_or(first.1))
    }

    /// The answer of the turn that starts at `rowid`. A resume sends the same
    /// message again on its own row, so the answers it cut stand before the good
    /// one, each traced `ripreso` before the resend: the answer is the one after
    /// the last trace, or that row while the resend has written nothing.
    fn answer_after(&self, db: &Connection, session: &str, rowid: i64) -> Result<Option<AssistantRow>, Fail> {
        let sql = "SELECT role, end_reason, content, blocks, timestamp FROM messages WHERE session_key = ?1 AND rowid > ?2 AND role IN ('user', 'assistant') ORDER BY rowid ASC LIMIT 64";
        let rows = db.prepare(sql).and_then(|mut query| {
            query
                .query_map(params![session, rowid], |r| Ok((r.get::<_, String>(0)?, AssistantRow { end_reason: r.get(1)?, content: r.get(2)?, blocks: r.get(3)?, ts: r.get(4)? })))?
                .collect::<Result<Vec<_>, _>>()
        });
        let mut answers: Vec<AssistantRow> = Vec::new();
        for (role, row) in rows.map_err(|e| e.to_string())? {
            if role == "assistant" {
                answers.push(row);
            } else if !answers.is_empty() {
                // The next message of the chat, not one that travelled with this turn.
                break;
            }
        }
        let traced = answers.iter().rposition(|row| self.blocks_of(row).iter().any(|b| b["kind"] == "ripreso"));
        let at = traced.map_or(0, |at| (at + 1).min(answers.len() - 1));
        Ok(answers.into_iter().nth(at))
    }

    fn blocks_of(&self, row: &AssistantRow) -> Vec<Value> {
        let text = self.runtime.decode_column(&row.blocks).unwrap_or_else(|| "[]".into());
        serde_json::from_str::<Vec<Value>>(&text).unwrap_or_default()
    }

    fn text_of(&self, row: &AssistantRow) -> String {
        if let Some(content) = self.runtime.decode_column(&row.content).filter(|c| !js_trim(c).is_empty()) {
            return content;
        }
        self.blocks_of(row).iter().filter(|b| b["kind"] == "text").filter_map(|b| b["text"].as_str()).collect()
    }

    /// The cut answer still gets a resend: inside the window, with attempts left.
    fn resume_owed(&self, db: &Connection, session: &str, first: &str, row: &AssistantRow) -> bool {
        let at = match &row.ts {
            Column::Text(text) => parse_date(text, &self.host.device_zone()),
            _ => None,
        };
        let (window, attempts) = self.runtime.resume_limits();
        at.is_some_and(|at| self.host.now_ms() - at < window) && self.runtime.resend_attempts(db, session, first).unwrap_or(0) < attempts
    }

    fn cut_awaiting_resume(&self, db: &Connection, session: &str) -> Result<bool, Fail> {
        let last = one(db, "SELECT id, rowid FROM messages WHERE session_key = ? AND role = 'user' ORDER BY rowid DESC LIMIT 1", [session], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
        let Some(last) = last else { return Ok(false) };
        let row = self.answer_after(db, session, Self::terminal_row(db, session, &last)?)?;
        Ok(row.is_some_and(|row| is_cut(&row) && self.resume_owed(db, session, &last.0, &row)))
    }

    pub fn turn_open(&self, db: &Connection, session: &str) -> Result<bool, Fail> {
        Ok(self.runtime.turn_live(session) || self.cut_awaiting_resume(db, session)?)
    }

    pub fn sent(&self, db: &Connection, session: &str, client_message_id: &str) -> Result<bool, Fail> {
        Ok(Self::user_row(db, session, client_message_id)?.is_some())
    }

    /// `None`: not closed yet. `Some(None)`: closed without a readable outcome.
    pub fn final_text(&self, db: &Connection, session: &str, client_message_id: &str) -> Result<Option<Option<String>>, Fail> {
        let Some(first) = Self::user_row(db, session, client_message_id)? else { return Ok(None) };
        let Some(row) = self.answer_after(db, session, Self::terminal_row(db, session, &first)?)? else { return Ok(None) };
        // A refusal or an empty turn ends `done` but carries an error block: no usable outcome.
        if row.end_reason.as_deref() == Some("done") {
            let failed = self.blocks_of(&row).iter().any(|b| b["kind"] == "error");
            return Ok(Some((!failed).then(|| self.text_of(&row))));
        }
        if is_cut(&row) && self.resume_owed(db, session, &first.0, &row) {
            return Ok(None);
        }
        Ok(Some(None))
    }

    pub fn was_cut(&self, db: &Connection, session: &str, client_message_id: &str) -> Result<bool, Fail> {
        let Some(first) = Self::user_row(db, session, client_message_id)? else { return Ok(false) };
        Ok(self.answer_after(db, session, Self::terminal_row(db, session, &first)?)?.is_some_and(|row| is_cut(&row)))
    }
}
