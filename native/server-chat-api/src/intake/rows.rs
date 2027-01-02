//! The rows of the messages that wait for a chat: written when a turn carries
//! them, or as soon as the project pause holds them.

use serde_json::Value;

use super::gate::IntakeState;
use super::waiting::{held_mark, mark_held_row, Waiting, HELD_ROWS_SQL};
use super::{js, obj};
use crate::ports::IntakePort;

/// Marks the rows of a page that the project pause holds. Unread, the page goes
/// out without the mark.
pub fn mark_held_rows(db: &rusqlite::Connection, session_key: &str, rows: &mut [Value]) {
    let read = db.prepare_cached(HELD_ROWS_SQL).and_then(|mut found| found.query_map([session_key], |r| r.get(0))?.collect());
    let held: Vec<String> = read.unwrap_or_default();
    rows.iter_mut().for_each(|row| mark_held_row(row, &held));
}

/// What the model reads of a waiting message: with the note worked out for its
/// own writer when it arrived, or the bare words when there is none.
pub(super) fn read_of(waiting: &Waiting) -> String {
    waiting.body["modelText"].as_str().unwrap_or(&waiting.text).to_string()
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
        super::bump_topic_activity(port, topic);
    }
}

/// The marks of the row of a message that waited.
fn waiting_marks(port: &impl IntakePort, waiting: &Waiting) -> Option<Value> {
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

/// The row of a message that waited: `(rowId, content)`.
pub(super) fn store_waiting(port: &impl IntakePort, state: &IntakeState, session_key: &str, topic: Option<&Value>, waiting: &Waiting) -> Result<(String, String), String> {
    // Written by the pause, or by a turn that never reached the model: the row is
    // there. Its sender may hold the id of a 202 of the machine ceiling.
    if let Some(row) = &waiting.row {
        port.waiting_taken(session_key, &waiting.id, row);
        return Ok((row.clone(), waiting.text.clone()));
    }
    let marks = waiting_marks(port, waiting);
    let content = Value::from(waiting.text.as_str());
    // Listed on disk before its row: the insert links the two in one write.
    state.room.join(session_key, Waiting { volatile: false, ..waiting.clone() })?;
    let stored = port.append_local_message(session_key, "user", &content, waiting.author.as_ref(), marks.as_ref(), Some(&waiting.key))?;
    let row = js::display_opt(stored.get("id"));
    state.room.bind(session_key, Waiting { row: Some(row.clone()), ..waiting.clone() }, None);
    port.idempotency_remember(&format!("{session_key} {}", waiting.key), &row);
    port.waiting_taken(session_key, &waiting.id, &row);
    if let Some(topic) = topic {
        port.broadcast_all(obj(vec![
            ("type", Some("message:new".into())), ("topicId", topic.get("id").cloned()), ("sessionKey", Some(session_key.into())),
            ("role", Some("user".into())), ("messageId", stored.get("id").cloned()), ("content", Some(content.clone())),
            ("preview", Some(js::slice_value(&content, 100))),
            ("blocks", stored.get("blocks").filter(|b| b.as_array().is_some_and(|a| !a.is_empty())).cloned()),
            ("clientMessageId", Some(waiting.key.as_str().into())),
        ]));
        super::bump_topic_activity(port, topic);
    }
    Ok((row, waiting.text.clone()))
}
