//! The final answer the provider reports at the end, and what of it the row
//! lacks (`server/lib/final-text-tail.ts`).

use serde_json::Value;

use crate::tool_output_store::text::{js_string, js_trim};

/// The text the timeline holds after its last tool call.
fn trailing_text(blocks: &[Value]) -> String {
    let mut parts = Vec::new();
    for block in blocks.iter().rev() {
        match block.get("kind").and_then(Value::as_str) {
            Some("tool") => break,
            Some("text") => parts.push(js_string(block.get("text"))),
            _ => {}
        }
    }
    parts.reverse();
    parts.concat()
}

/// The part of `final_text` the turn's `content` and timeline are missing, or ""
/// when they already have it or where it belongs cannot be told.
pub fn missing_final_text(content: &str, blocks: &[Value], final_text: Option<&str>) -> String {
    let Some(final_text) = final_text.filter(|t| !js_trim(t).is_empty()) else { return String::new() };
    if let Some(rest) = final_text.strip_prefix(content).filter(|rest| !rest.is_empty()) {
        return rest.to_string();
    }
    if content.contains(js_trim(final_text)) {
        return String::new();
    }
    let tail = trailing_text(blocks);
    if js_trim(&tail).is_empty() {
        return final_text.to_string();
    }
    final_text.strip_prefix(&tail).unwrap_or_default().to_string()
}

/// The final text of a provider's end message, for the native runtime only.
pub fn native_result_text(provider_name: Option<&str>, message: Option<&Value>) -> Option<String> {
    if provider_name != Some("topics") {
        return None;
    }
    message?.get("result")?.as_str().map(str::to_string)
}
