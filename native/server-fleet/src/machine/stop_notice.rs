//! The line under a turn the machine stopped before it said anything
//! (`machine-stop-notice.ts`, card 46617a7f).

use serde_json::{json, Value};

use crate::ports::machine::Chat;

/// The block, with the sentence a client older than it prints as prose.
pub fn machine_stop_block(cause: &str, chat: &dyn Chat) -> Value {
    json!({ "kind": "machine-stop", "cause": cause, "text": chat.stop_text(cause) })
}

/// Is this row one of the machine's own prompts?
pub fn is_machine_envelope(row: Option<&Value>) -> bool {
    row.is_some_and(|row| {
        row["role"] == "user" && row["blocks"].as_array().is_some_and(|blocks| blocks.iter().any(|b| b["kind"] == "dispatched-envelope" || b["kind"] == "scheduled-job"))
    })
}

/// Only when the thread ends on the user message the stopped turn was answering.
pub fn needs_machine_stop_notice(thread: &[Value], answered_message_id: Option<&str>) -> bool {
    let Some(id) = answered_message_id.filter(|id| !id.is_empty()) else { return false };
    thread.last().is_some_and(|last| last["id"] == id && last["role"] == "user")
}

#[derive(Debug, Clone, Copy)]
pub struct StoppedTurn<'a> {
    pub session_key: &'a str,
    pub topic_id: &'a str,
    pub cause: &'a str,
    pub answered_message_id: &'a str,
}

/// Writes the line and tells the screens, when the chat needs it.
pub fn leave_machine_stop_notice(chat: &dyn Chat, turn: StoppedTurn<'_>) {
    if !is_machine_envelope(chat.message_by_id(turn.answered_message_id).as_ref()) {
        return;
    }
    let thread = chat.local_thread(turn.session_key);
    if !needs_machine_stop_notice(&thread, Some(turn.answered_message_id)) {
        return;
    }
    let mut blocks = vec![machine_stop_block(turn.cause, chat)];
    blocks.extend(chat.take_closed_notices(turn.session_key));
    let id = chat.append_assistant(turn.session_key, &blocks);
    let content = blocks.iter().map(|b| b["text"].as_str().unwrap_or("")).collect::<Vec<_>>().join(" ");
    chat.broadcast(json!({
        "type": "message:new", "topicId": turn.topic_id, "sessionKey": turn.session_key, "role": "assistant",
        "messageId": id, "content": content, "preview": "", "blocks": blocks,
    }));
}
