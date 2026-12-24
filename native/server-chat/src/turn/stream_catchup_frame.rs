//! `lib/stream-catchup-frame.ts`: the replay of a turn still in flight for a
//! window that connects now. The text of the turn always travels whole.

use std::collections::HashMap;

use serde_json::{json, Map, Value};

use super::js_values::truthy;
use crate::ports::LeanToolCall;

/// The registry entry of a live stream, minus what the frame does not ship.
#[derive(Debug, Default, Clone)]
pub struct CatchupStream {
    pub content: String,
    pub thinking: String,
    pub is_thinking: bool,
    pub message_id: String,
    pub retry: Option<Value>,
    pub slow: bool,
    /// Live output of the tools still running, by tool call id.
    pub live_tool_tails: HashMap<String, String>,
    /// On a re-adopted turn, the replay so far.
    pub replayed_blocks: Option<Vec<Value>>,
}

fn is_finished(call: &Value) -> bool {
    matches!(call.get("status").and_then(Value::as_str), Some("success" | "error"))
}

fn lean_finished(call: &Value, lean: &dyn LeanToolCall) -> Option<Value> {
    if !truthy(call) || !is_finished(call) {
        return None;
    }
    lean.strip(call)
}

fn with_tail(call: &Value, tails: &HashMap<String, String>) -> Option<Value> {
    if !truthy(call) || is_finished(call) {
        return None;
    }
    let tail = tails.get(call.get("id")?.as_str()?).filter(|t| !t.is_empty())?;
    let mut call = call.as_object()?.clone();
    call.insert("result".into(), json!(tail));
    Some(Value::Object(call))
}

/// Applies `change` to the tool call of each block; `None` when none changed.
fn map_blocks(blocks: &[Value], change: impl Fn(&Value) -> Option<Value>) -> Option<Vec<Value>> {
    let mut out = blocks.to_vec();
    let mut changed = false;
    for block in &mut out {
        let Some(new) = block.get("toolCall").filter(|c| truthy(c)).and_then(&change) else { continue };
        block["toolCall"] = new;
        changed = true;
    }
    changed.then_some(out)
}

fn map_calls(calls: &[Value], change: impl Fn(&Value) -> Option<Value>) -> Option<Vec<Value>> {
    let new: Vec<Option<Value>> = calls.iter().map(change).collect();
    new.iter().any(Option::is_some).then(|| calls.iter().zip(new).map(|(old, new)| new.unwrap_or_else(|| old.clone())).collect())
}

fn non_empty(message: &Value, key: &str) -> Option<Vec<Value>> {
    message.get(key).and_then(Value::as_array).filter(|a| !a.is_empty()).cloned()
}

/// The message with each running tool's live tail as its `result`.
pub fn with_live_tool_tails(message: &Value, tails: &HashMap<String, String>) -> Value {
    let mut out = message.clone();
    if tails.is_empty() {
        return out;
    }
    for key in ["blocks", "toolCalls"] {
        let Some(list) = non_empty(message, key) else { continue };
        let new = match key {
            "blocks" => map_blocks(&list, |c| with_tail(c, tails)),
            _ => map_calls(&list, |c| with_tail(c, tails)),
        };
        if let Some(new) = new {
            out[key] = Value::Array(new);
        }
    }
    out
}

/// A row of a turn in flight as its readers see it: on a re-adopted turn, the
/// replay so far in place of the body on disk.
pub fn as_replayed(message: &Value, stream: Option<&CatchupStream>) -> Value {
    let Some((stream, blocks)) = stream.and_then(|s| Some((s, s.replayed_blocks.as_ref()?))) else { return message.clone() };
    let mut out = message.as_object().cloned().unwrap_or_default();
    out.insert("content".into(), json!(stream.content));
    match stream.thinking.is_empty() {
        true => out.shift_remove("thinking"),
        false => out.insert("thinking".into(), json!(stream.thinking)),
    };
    out.shift_remove("toolCalls");
    out.insert("blocks".into(), Value::Array(blocks.clone()));
    Value::Object(out)
}

/// The `toolCalls` / `blocks` pair as the catch-up ships them: finished calls
/// trimmed, and no flat bucket when there are blocks to read it from.
pub fn lean_catchup_message(partial: &Value, lean: &dyn LeanToolCall) -> Value {
    let mut out = Map::new();
    let has_blocks = non_empty(partial, "blocks").is_some();
    if !has_blocks {
        if let Some(calls) = partial.get("toolCalls") {
            let new = non_empty(partial, "toolCalls").and_then(|c| map_calls(&c, |c| lean_finished(c, lean)));
            out.insert("toolCalls".into(), new.map(Value::Array).unwrap_or_else(|| calls.clone()));
        }
    }
    if let Some(blocks) = partial.get("blocks") {
        let new = non_empty(partial, "blocks").and_then(|b| map_blocks(&b, |c| lean_finished(c, lean)));
        out.insert("blocks".into(), new.map(Value::Array).unwrap_or_else(|| blocks.clone()));
    }
    Value::Object(out)
}

/// The whole `stream:catchup` frame for one active stream.
pub fn build_stream_catchup_frame(session_key: &str, topic_id: Option<&str>, stream: &CatchupStream, partial: &Value, lean: &dyn LeanToolCall) -> Value {
    let shown = match &stream.replayed_blocks {
        Some(blocks) => json!({ "blocks": blocks }),
        None => partial.clone(),
    };
    let message = with_live_tool_tails(&lean_catchup_message(&shown, lean), &stream.live_tool_tails);
    let mut out = Map::new();
    out.insert("type".into(), json!("stream:catchup"));
    out.insert("sessionKey".into(), json!(session_key));
    out.extend(topic_id.map(|t| ("topicId".to_string(), json!(t))));
    out.insert("messageId".into(), json!(stream.message_id));
    out.insert("content".into(), json!(stream.content));
    out.insert("thinking".into(), json!(stream.thinking));
    out.insert("isThinking".into(), json!(stream.is_thinking));
    for key in ["toolCalls", "blocks"] {
        out.extend(message.get(key).map(|v| (key.to_string(), v.clone())));
    }
    if stream.replayed_blocks.is_some() {
        out.insert("reattached".into(), json!(true));
    }
    out.extend(stream.retry.as_ref().filter(|r| truthy(r)).map(|r| ("retry".to_string(), r.clone())));
    if stream.slow {
        out.insert("slow".into(), json!(true));
    }
    Value::Object(out)
}
