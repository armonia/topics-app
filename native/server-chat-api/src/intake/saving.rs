//! `chat-saving-hold.ts`: what the saving-phase hold does to the chat. The hold
//! itself (`services/saving-hold.ts`) is another card's; it calls these.

use serde_json::{json, Value};

use super::{js, obj};
use crate::ports::IntakePort;

/// Stores and announces the person's message; `None` lets the message pass.
pub fn store_user_row(port: &impl IntakePort, key: &str, text: &str, client_message_id: Option<&str>, author: Option<&Value>) -> Option<String> {
    let stored = port.append_local_message(key, "user", &text.into(), author, None, client_message_id).ok()?;
    if let Some(topic) = port.topic_by_session_key(key) {
        port.broadcast_all(obj(vec![
            ("type", Some("message:new".into())), ("topicId", topic.get("id").cloned()), ("sessionKey", Some(key.into())), ("role", Some("user".into())),
            ("messageId", stored.get("id").cloned()), ("content", Some(text.into())), ("preview", Some(js::slice(text, 100).into())),
            ("clientMessageId", client_message_id.filter(|c| !c.is_empty()).map(Value::from)),
        ]));
    }
    stored["id"].as_str().map(str::to_string)
}

/// Writes the panel that asks. The sentence is the app's, shown to the user.
pub fn paint_panel(port: &impl IntakePort, key: &str, call: &Value) -> Option<String> {
    let blocks = json!([{ "kind": "tool", "toolCall": call }]);
    // The row needs a line of text: the client drops a `message:new` with an empty body.
    let content = "Messaggio in attesa: fase risparmio.";
    let stored = port.append_local_message(key, "assistant", &content.into(), None, Some(&blocks), None).ok()?;
    if let Some(topic) = port.topic_by_session_key(key) {
        port.broadcast_all(obj(vec![
            ("type", Some("message:new".into())), ("topicId", topic.get("id").cloned()), ("sessionKey", Some(key.into())), ("role", Some("assistant".into())),
            ("messageId", stored.get("id").cloned()), ("content", Some(content.into())), ("preview", Some(content.into())), ("blocks", Some(blocks)),
        ]));
    }
    stored["id"].as_str().map(str::to_string)
}

/// Records the answer on the panel `{rowId, toolCallId, question}`.
pub fn settle_panel(port: &impl IntakePort, key: &str, panel: &Value, answer: &str) {
    let mut answers = serde_json::Map::new();
    answers.insert(panel["question"].as_str().unwrap_or("").to_string(), answer.into());
    let response = json!({ "kind": "questions", "answers": answers, "submittedAt": topics_server_core::js::iso_time(topics_server_core::js::now_ms()) });
    let call_id = js::display_opt(panel.get("toolCallId"));
    if let Some(row) = panel["rowId"].as_str().filter(|r| !r.is_empty()) {
        port.update_tool_call_fields(key, &call_id, json!({ "status": "success", "userResponse": response }), Some(row));
    }
    port.broadcast_all(obj(vec![
        ("type", Some("stream:tool_update".into())), ("sessionKey", Some(key.into())),
        ("topicId", port.topic_by_session_key(key).and_then(|t| t.get("id").cloned())),
        ("toolCallId", panel.get("toolCallId").cloned()), ("status", Some("success".into())), ("userResponse", Some(response)),
    ]));
}
