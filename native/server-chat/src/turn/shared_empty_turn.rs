//! `shared/empty-turn.ts`: a turn that produced nothing leaves nothing.

use serde_json::Value;

use super::js_values::{kind, trim, truthy};

/// The words with which the CLI says it has nothing to say.
pub fn is_no_content_sentinel(text: Option<&str>) -> bool {
    matches!(trim(text.unwrap_or("")), "(no content)" | "No response requested.")
}

fn has_items(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Array(items) => !items.is_empty(),
        Value::String(text) => {
            let text = trim(text);
            if text.is_empty() || text == "[]" || text == "null" {
                return false;
            }
            match serde_json::from_str::<Value>(text) {
                Ok(Value::Array(items)) => !items.is_empty(),
                Ok(parsed) => !parsed.is_null(),
                Err(_) => true,
            }
        }
        _ => true,
    }
}

fn blocks_are_only_empty_text(value: &Value) -> bool {
    if !has_items(value) {
        return false;
    }
    let parsed;
    let blocks = match value {
        Value::Array(items) => items,
        Value::String(text) => match serde_json::from_str::<Value>(text) {
            Ok(Value::Array(items)) => {
                parsed = items;
                &parsed
            }
            _ => return false,
        },
        _ => return false,
    };
    !blocks.is_empty()
        && blocks.iter().all(|block| {
            if !truthy(block) {
                return false;
            }
            match kind(block) {
                "woken" => true,
                "text" => {
                    let text = block.get("text").and_then(Value::as_str).unwrap_or("");
                    trim(text).is_empty() || is_no_content_sentinel(Some(text))
                }
                _ => false,
            }
        })
}

/// `true` when the assistant's turn produced nothing to show. `message` has
/// `role`, `content`, `thinking`, `toolCalls`, `blocks`, `media`.
pub fn is_empty_assistant_turn(message: &Value) -> bool {
    let field = |name: &str| message.get(name).unwrap_or(&Value::Null);
    let text = |name: &str| trim(field(name).as_str().unwrap_or(""));
    if field("role").as_str().is_some_and(|role| !role.is_empty() && role != "assistant") {
        return false;
    }
    let content = text("content");
    if !content.is_empty() && !is_no_content_sentinel(Some(content)) {
        return false;
    }
    if !text("thinking").is_empty() || has_items(field("toolCalls")) {
        return false;
    }
    if has_items(field("blocks")) && !blocks_are_only_empty_text(field("blocks")) {
        return false;
    }
    !has_items(field("media"))
}
