//! `server/services/card-origin-notice.ts`: one line in the chat a card came
//! from, with the link to it.

use serde_json::json;
use topics_server_core::rusqlite::{Connection, OptionalExtension};

use super::text;
use crate::ports::CardPorts;

const TITLE_MAX_CHARS: usize = 120;

pub fn card_origin_text(task_id: &str, title: &str) -> String {
    let collapsed = text::collapse(title);
    let short = text::clip(text::trim(&collapsed), TITLE_MAX_CHARS);
    format!("È diventata una card: «{short}». [Apri la card](/task/{task_id})") // allow-italian: line shown in chat
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CardOriginInput {
    pub task_id: String,
    pub project_id: String,
    pub title: String,
    pub created_by: String,
    pub session_key: String,
    pub topic_id: String,
}

/// The highest order of a chat and its last row.
pub fn last_row(db: &Connection, session_key: &str) -> topics_server_core::rusqlite::Result<(i64, Option<String>)> {
    let max: i64 = db.query_row("SELECT COALESCE(MAX(sort_order), -1) FROM messages WHERE session_key = ?1", [session_key], |r| r.get(0))?;
    let last = db
        .query_row("SELECT id FROM messages WHERE session_key = ?1 ORDER BY sort_order DESC, rowid DESC LIMIT 1", [session_key], |r| r.get(0))
        .optional()?;
    Ok((max, last))
}

/// The text written, or `None` when the chat could not be written to.
pub fn confirm_card_origin(db: &Connection, ports: &dyn CardPorts, input: &CardOriginInput) -> Option<String> {
    let content = card_origin_text(&input.task_id, &input.title);
    let blocks = json!([{ "kind": "card-born", "taskId": input.task_id, "title": input.title }]);
    let id = ports.uuid();
    let (max, parent) = last_row(db, &input.session_key).ok()?;
    ports
        .insert_chat_message(json!({
            "id": id, "session_key": input.session_key, "role": "assistant", "content": content, "blocks": blocks.to_string(),
            "partial": 0, "timestamp": ports.now(), "sort_order": max.saturating_add(1), "parent_id": parent, "branch_index": 0,
        }))
        .ok()?;
    ports.broadcast(json!({
        "type": "message:new", "topicId": input.topic_id, "sessionKey": input.session_key, "role": "assistant",
        "messageId": id, "content": content, "preview": text::head(&content, 100), "blocks": blocks,
    }));
    let title = if input.title.is_empty() { "Task" } else { &input.title };
    ports.record_activity(json!({
        "category": "board", "level": "info", "title": "card aperta da una chat", // allow-italian: activity log
        "detail": format!("{title} (da {})", input.created_by), // allow-italian: activity log
        "entityType": "task", "entityId": input.task_id, "actor": input.created_by, "sessionKey": input.session_key,
        "metadata": { "projectId": input.project_id, "createdBy": input.created_by, "topicId": input.topic_id },
    }));
    Some(content)
}
