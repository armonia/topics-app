//! A message the project pause holds, as its chat sees it: the row written
//! while it waits and the mark it is read with.

use rusqlite::Connection;
use serde_json::Value;

use super::waiting::Waiting;
use super::{bump_topic_activity, js, obj, IntakeState};
use crate::ports::IntakePort;

/// The rows of a chat whose message the project pause still holds.
pub const HELD_ROWS_SQL: &str =
    "SELECT row_id FROM waiting_messages WHERE session_key = ? AND row_id IS NOT NULL AND json_extract(body, '$.pausedProject') IS NOT NULL";

/// The block such a row is read with while it waits. Never stored on the row:
/// the line says what is held, so nothing has to be cleared once it goes.
pub fn held_mark() -> Value {
    serde_json::json!({ "kind": "held", "reason": "project-paused" })
}

/// Adds [`held_mark`] to the row of a page that is in `held`.
pub fn mark_held_row(row: &mut Value, held: &[String]) {
    if !row["id"].as_str().is_some_and(|id| held.iter().any(|h| h == id)) {
        return;
    }
    match row["blocks"].as_array_mut() {
        Some(blocks) => blocks.push(held_mark()),
        None => row["blocks"] = Value::Array(vec![held_mark()]),
    }
}

/// A page of a chat with its held rows marked. If the line cannot be read, the
/// page goes out without the mark.
pub fn marked_rows(db: &Connection, session_key: &str, mut rows: Vec<Value>) -> Value {
    let read = db.prepare_cached(HELD_ROWS_SQL).and_then(|mut held| held.query_map([session_key], |r| r.get(0))?.collect());
    let held: Vec<String> = read.unwrap_or_default();
    rows.iter_mut().for_each(|row| mark_held_row(row, &held));
    Value::Array(rows)
}

/// Writes the row of a message the pause holds and lists it, so the chat shows
/// it and the next turn carries it. The pause has its own copy already: a
/// failure here costs the sight of it, not the message.
pub(super) fn show_held(port: &impl IntakePort, state: &IntakeState, session_key: &str, topic: Option<&Value>, mut waiting: Waiting) {
    if let Some(listed) = state.room.get(session_key, &waiting.key) {
        if listed.row.is_some() || listed.taken {
            return;
        }
        // In line without a row (under the ceiling, or queued): listed anew, as held.
        state.room.leave(session_key, &waiting.key);
        waiting.id = listed.id;
    }
    // The project went on meanwhile and its send wrote the row.
    if port.row_stored_under_key(session_key, &waiting.key).is_some() {
        return;
    }
    let key = waiting.key.clone();
    let written = state.room.join(session_key, waiting.clone()).and_then(|()| {
        let content = Value::from(waiting.text.as_str());
        let stored = port.append_local_message(session_key, "user", &content, waiting.author.as_ref(), waiting_marks(port, &waiting).as_ref(), Some(&key))?;
        Ok((content, stored))
    });
    let (content, stored) = match written {
        Ok(written) => written,
        Err(error) => {
            eprintln!("[chat] {session_key}: a held message is not shown in its chat: {error}");
            state.room.leave(session_key, &key);
            return;
        }
    };
    let row = js::display_opt(stored.get("id"));
    state.room.bind(session_key, Waiting { row: Some(row.clone()), ..waiting }, None);
    state.room.release(session_key, std::slice::from_ref(&key));
    port.idempotency_remember(&format!("{session_key} {key}"), &row);
    if let Some(topic) = topic {
        let mut blocks = stored["blocks"].as_array().cloned().unwrap_or_default();
        blocks.push(held_mark());
        port.broadcast_all(obj(vec![
            ("type", Some("message:new".into())), ("topicId", topic.get("id").cloned()), ("sessionKey", Some(session_key.into())),
            ("role", Some("user".into())), ("messageId", stored.get("id").cloned()), ("content", Some(content.clone())),
            ("preview", Some(js::slice_value(&content, 100))),
            ("blocks", Some(blocks.into())),
            ("clientMessageId", Some(key.as_str().into())),
        ]));
        bump_topic_activity(port, topic);
    }
}

/// The marks of the row of a message that waited.
pub(super) fn waiting_marks(port: &impl IntakePort, waiting: &Waiting) -> Option<Value> {
    let field = |name: &str| waiting.body.get(name).cloned();
    port.user_row_marks(obj(vec![
        ("goalNudge", field("goalNudge")),
        ("hookNudge", field("hookNudge")),
        ("hookAsker", field("hookAsker")),
        ("toolBudgetResume", field("toolBudgetResume")),
        ("dispatched", Some((waiting.body["dispatched"] == Value::Bool(true)).into())),
        ("commentIds", field("dispatchedFor")),
        ("processExit", field("processExit")),
        ("subagentResults", field("subagentResults")),
        ("subagentResultsShown", field("subagentResultsShown")),
        ("cardOutcome", field("cardOutcome")),
        ("route", waiting.sender.get("route").cloned()),
        ("cards", waiting.sender.get("cards").cloned()),
        ("byPerson", waiting.sender.get("byPerson").cloned()),
    ]))
}
