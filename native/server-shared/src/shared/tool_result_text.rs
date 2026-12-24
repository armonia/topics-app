//! `shared/tool-result-text.ts`: the text of a `tool_result`, which on the wire
//! is not always text. `unwrapStoredToolResult` is read by the client alone.

use serde_json::Value;
use topics_server_core::js;

use crate::shared::views_util::get;

fn text_of<'a>(block: &'a Value, key: &str) -> Option<&'a str> {
    get(block, key).and_then(Value::as_str)
}

pub fn tool_result_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        Value::Array(items) => {
            let mut parts: Vec<&str> = Vec::new();
            let mut unknown = 0;
            for raw in items {
                if let Value::String(s) = raw {
                    if !s.is_empty() {
                        parts.push(s);
                    }
                    continue;
                }
                let kind = text_of(raw, "type");
                match (kind, text_of(raw, "text"), text_of(raw, "tool_name")) {
                    (Some("text"), Some(text), _) => {
                        if !text.is_empty() {
                            parts.push(text);
                        }
                    }
                    (Some("tool_reference"), _, Some(name)) => parts.push(name),
                    (Some("image"), _, _) => parts.push("[immagine]"),
                    // An unknown shape with a `text` field: that is the content.
                    (_, Some(text), _) if !text.is_empty() => parts.push(text),
                    _ => unknown += 1,
                }
            }
            if parts.is_empty() {
                return if unknown > 0 { js::stringify(content) } else { String::new() };
            }
            parts.join("\n")
        }
        Value::Object(_) if text_of(content, "type") == Some("text") => {
            text_of(content, "text").map_or_else(|| js::stringify(content), str::to_string)
        }
        _ => js::stringify(content),
    }
}
