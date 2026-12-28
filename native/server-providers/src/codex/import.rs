//! `lib/codex-transcript-import.ts`: chat messages out of a rollout. The
//! values are `StoredMessage`s, keys in Bun's order.

use std::collections::HashMap;

use serde_json::{json, Map, Value};

use super::util::trim;
use crate::core::procs::random_uuid;

/// Context Codex injects as a user message.
const INJECTED_PREFIXES: [&str; 4] = ["# AGENTS.md instructions", "<environment_context>", "<user_instructions>", "<turn_aborted>"];

fn block_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks.iter().filter_map(|b| b["text"].as_str()).collect(),
        _ => String::new(),
    }
}

fn push(out: &mut Vec<Value>, parent_id: Option<&str>, role: &str, content: &str, tool: Option<Value>, timestamp: &str) {
    let parent = out.last().map(|m| m["id"].clone()).unwrap_or_else(|| parent_id.map_or(Value::Null, Value::from));
    let mut message = Map::new();
    message.insert("id".into(), random_uuid().into());
    message.insert("role".into(), role.into());
    message.insert("content".into(), content.into());
    if let Some(tool) = tool {
        message.insert("toolCalls".into(), json!([tool]));
    }
    message.insert("timestamp".into(), timestamp.into());
    message.insert("parentId".into(), parent);
    message.insert("branchIndex".into(), 0.into());
    if role == "assistant" {
        message.insert("endReason".into(), "done".into());
    }
    out.push(Value::Object(message));
}

pub fn parse_rollout(text: &str, parent_id: Option<&str>) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    // call id to the message that holds the call.
    let mut pending: HashMap<String, usize> = HashMap::new();
    for line in text.split('\n') {
        let trimmed = trim(line);
        if !trimmed.starts_with('{') {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(trimmed) else { continue };
        let payload = &record["payload"];
        if record["type"] != "response_item" || !(payload.is_object() || payload.is_array()) {
            continue;
        }
        let timestamp = record["timestamp"].as_str().unwrap_or("1970-01-01T00:00:00.000Z");
        let call_id = payload["call_id"].as_str();
        let role = payload["role"].as_str().unwrap_or("");
        match payload["type"].as_str() {
            Some("message") if role == "user" || role == "assistant" => {
                let body = block_text(&payload["content"]);
                let body = trim(&body);
                if body.is_empty() || (role == "user" && INJECTED_PREFIXES.iter().any(|p| body.starts_with(p))) {
                    continue;
                }
                push(&mut out, parent_id, role, body, None, timestamp);
            }
            Some("function_call") => {
                let Some(call_id) = call_id else { continue };
                let arguments = match &payload["arguments"] {
                    Value::String(s) => serde_json::from_str(s).unwrap_or(Value::Null),
                    other => other.clone(),
                };
                let arguments = if arguments.is_object() || arguments.is_array() { arguments } else { json!({}) };
                let name = payload["name"].as_str().unwrap_or("tool");
                pending.insert(call_id.to_string(), out.len());
                push(&mut out, parent_id, "assistant", "", Some(json!({ "id": call_id, "name": name, "args": arguments, "status": "success" })), timestamp);
            }
            Some("function_call_output") => {
                let Some(at) = call_id.and_then(|id| pending.remove(id)) else { continue };
                let output = &payload["output"];
                let result = output.as_str().map(str::to_string).unwrap_or_else(|| block_text(output));
                if let Some(call) = out.get_mut(at).and_then(|m| m["toolCalls"][0].as_object_mut()) {
                    call.insert("result".into(), result.into());
                }
            }
            _ => {}
        }
    }
    out
}
