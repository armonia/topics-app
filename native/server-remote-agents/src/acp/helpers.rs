//! Small pieces with no state of their own.

use std::sync::{Mutex, MutexGuard, PoisonError};

use serde_json::{json, Value};

use super::js;

/// A panic elsewhere must not take the provider down with it.
pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The first option of that `kind` among those the agent offered.
pub fn find_option<'a>(options: &'a [Value], kind: &str) -> Option<&'a Value> {
    options.iter().find(|option| option.get("kind").and_then(Value::as_str) == Some(kind))
}

/// The answer to `session/request_permission`: the most permissive option
/// offered. A prompt nobody looks at would block a headless agent forever.
pub fn grant_permission(params: &Value) -> Value {
    let options = params.get("options").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let pick =
        find_option(options, "allow_always").or_else(|| find_option(options, "allow_once")).or_else(|| options.first());
    match pick.map(|option| js::text(option, "optionId")).filter(|id| !id.is_empty()) {
        Some(id) => json!({ "outcome": { "outcome": "selected", "optionId": id } }),
        None => json!({ "outcome": { "outcome": "cancelled" } }),
    }
}

#[derive(Clone, Debug)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

/// The conversation as one text, for agents that take a prompt and not a list.
/// Whatever is not the user's keeps its role in front.
pub fn flatten_messages(messages: &[ChatMessage]) -> String {
    messages
        .iter()
        .map(|m| if m.role == "user" { m.content.clone() } else { format!("[{}] {}", m.role, m.content) })
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// The reasons ACP gives for the end of a turn.
pub fn is_stop_reason(reason: &str) -> bool {
    matches!(reason, "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled")
}

/// How a turn that failed with `message` ends, when it counts as cancelled: the
/// part of `classifyTurnError` that ACP can tell apart. Every other failure is
/// an error carrying the message as it is.
pub fn cancelled_by(message: &str, asked: Option<&str>) -> Option<Value> {
    let cause = if message.to_ascii_lowercase().contains("wall-clock") {
        "wall-clock"
    } else if message == "ABORTED" {
        asked.unwrap_or("provider-error")
    } else if message == "SESSION_RESET" {
        "session-reset"
    } else {
        return None;
    };
    Some(json!({ "end": "cancelled", "cause": cause, "detail": message }))
}
