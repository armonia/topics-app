//! `shared/chat-find.ts`: find inside one conversation. Offsets are UTF-16
//! units, as the client counts them.

use serde::Serialize;
use serde_json::Value;

use super::util::{js_entries, utf16_len};

/// At most this many positions travel; the total stays exact.
pub const CHAT_FIND_MAX_HITS: usize = 5000;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatFindHit {
    pub message_id: String,
    /// `text`, `thinking`, `tool`.
    pub part: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    pub offset: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ChatFindResult {
    pub total: usize,
    pub hits: Vec<ChatFindHit>,
    pub truncated: bool,
}

fn collect_strings(value: &Value, out: &mut Vec<String>, depth: usize) {
    if depth > 8 {
        return;
    }
    match value {
        Value::String(s) if !s.is_empty() => out.push(s.clone()),
        Value::Array(items) => items.iter().for_each(|v| collect_strings(v, out, depth + 1)),
        Value::Object(map) => {
            for (key, v) in js_entries(map) {
                if key != "type" {
                    collect_strings(v, out, depth + 1);
                }
            }
        }
        _ => {}
    }
}

fn non_empty<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// The text a tool call is searched in: its typed detail, or args and result.
fn tool_search_text(call: &Value) -> String {
    let mut parts = Vec::new();
    match call.get("detail") {
        Some(detail @ (Value::Object(_) | Value::Array(_))) => collect_strings(detail, &mut parts, 0),
        _ => {
            if let Some(args) = call.get("args") {
                collect_strings(args, &mut parts, 0);
            }
            parts.extend(non_empty(call, "result").map(str::to_string));
        }
    }
    parts.extend(non_empty(call, "error").map(str::to_string));
    parts.join("\n")
}

struct Part {
    part: &'static str,
    text: String,
    tool_call_id: Option<String>,
}

fn tool_part(call: &Value) -> Part {
    Part { part: "tool", text: tool_search_text(call), tool_call_id: call.get("id").and_then(Value::as_str).map(str::to_string) }
}

/// The searchable parts of one message, in the order the bubble shows them.
fn message_parts(message: &Value) -> Vec<Part> {
    let mut out = Vec::new();
    let plain = |part, text: &str| Part { part, text: text.to_string(), tool_call_id: None };
    if let Some(blocks) = message.get("blocks").and_then(Value::as_array).filter(|b| !b.is_empty()) {
        for block in blocks {
            let kind = block.get("kind").and_then(Value::as_str).unwrap_or("");
            let text = block.get("text").and_then(Value::as_str);
            match (kind, text) {
                ("text" | "error", Some(text)) => out.push(plain("text", text)),
                ("thinking", Some(text)) => out.push(plain("thinking", text)),
                ("tool", _) => {
                    if let Some(call @ (Value::Object(_) | Value::Array(_))) = block.get("toolCall") {
                        out.push(tool_part(call));
                    }
                }
                _ => {}
            }
        }
        return out;
    }
    if let Some(content) = non_empty(message, "content") {
        out.push(plain("text", content));
    }
    if let Some(thinking) = non_empty(message, "thinking") {
        out.push(plain("thinking", thinking));
    }
    if let Some(calls) = message.get("toolCalls").and_then(Value::as_array) {
        out.extend(calls.iter().map(tool_part));
    }
    out
}

/// Searches `messages` (in conversation order) for `query`, appending to `into`,
/// so a long chat can be fed one batch at a time.
pub fn append_chat_find(into: &mut ChatFindResult, messages: &[Value], query: &str, match_case: bool, max_hits: Option<usize>) {
    if query.is_empty() {
        return;
    }
    let cap = max_hits.unwrap_or(CHAT_FIND_MAX_HITS);
    let needle = if match_case { query.to_string() } else { query.to_lowercase() };
    for message in messages {
        let id = message.get("id").and_then(Value::as_str).unwrap_or("");
        for part in message_parts(message) {
            let hay = if match_case { part.text } else { part.text.to_lowercase() };
            let (mut seen_bytes, mut seen_units) = (0, 0);
            for (at, _) in hay.match_indices(&needle) {
                seen_units += utf16_len(&hay[seen_bytes..at]);
                seen_bytes = at;
                into.total += 1;
                if into.hits.len() < cap {
                    into.hits.push(ChatFindHit { message_id: id.to_string(), part: part.part, tool_call_id: part.tool_call_id.clone(), offset: seen_units });
                } else {
                    into.truncated = true;
                }
            }
        }
    }
}
