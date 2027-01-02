//! `lib/stream-catchup-frame.ts`: the replay of a turn still in flight for a
//! window that connects now. The text of the turn always travels whole.

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::{json, Map, Value};
use topics_server_shared::server::secret_redaction::redact_secrets;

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
    pub replayed_blocks: Option<Arc<Vec<Value>>>,
    /// What was said after `replayed_blocks` was taken.
    pub replayed_tail: Vec<Value>,
}

/// The timeline with what came after it: a piece goes on the block it continues.
fn with_replayed_tail(mut blocks: Vec<Value>, tail: &[Value]) -> Vec<Value> {
    for piece in tail {
        let same = blocks.last_mut().filter(|b| b["kind"] == piece["kind"]).map(|b| &mut b["text"]);
        match (same, piece["text"].as_str()) {
            (Some(Value::String(said)), Some(new)) => said.push_str(new),
            _ => blocks.push(piece.clone()),
        }
    }
    blocks
}

/// A live row is read a moment apart from its text in memory, and each may be behind the other: whichever is behind gets
/// the rest. The bubble draws the blocks, so a text ahead of them was a hole in the answer.
pub fn in_step(row: &mut Value, content: &mut String, thinking: &mut String) {
    let blocks = row["blocks"].as_array().cloned().unwrap_or_default();
    // A row from before the timeline is drawn from its flat fields.
    if blocks.is_empty() && non_empty(row, "toolCalls").is_some() {
        return;
    }
    let mut blocks = blocks;
    let reasoning_last = blocks.last().is_some_and(|b| b["kind"] == "thinking");
    let mut behind = Vec::new();
    for (kind, text) in if reasoning_last { [("thinking", thinking), ("text", content)] } else { [("text", content), ("thinking", thinking)] } {
        let drawn: String = blocks.iter().filter(|b| b["kind"] == kind).filter_map(|b| b["text"].as_str()).collect();
        // The row masks a secret, the text in memory does not: compared as the row writes it, sent as it is, since the
        // pieces count their place on the original.
        let written = redact_secrets(text).into_owned();
        match written.strip_prefix(drawn.as_str()) {
            Some("") => {}
            Some(rest) => behind.push(json!({ "kind": kind, "text": rest })),
            None if drawn.starts_with(written.as_str()) => {
                if written == *text {
                    *text = drawn;
                }
            }
            // A secret was halfway when the row was written, too short to be masked: its beginning gives way to the mask.
            None if written != *text => {
                let same = written.char_indices().zip(drawn.chars()).find(|((_, a), b)| a != b).map_or(0, |((at, _), _)| at);
                let over = drawn.len() - same;
                let last = blocks.iter_mut().rev().find(|b| b["kind"] == kind).and_then(|b| match &mut b["text"] {
                    Value::String(said) if said.len() >= over => Some(said),
                    _ => None,
                });
                if let Some(said) = last {
                    said.truncate(said.len() - over);
                    behind.push(json!({ "kind": kind, "text": written[same..] }));
                }
            }
            None => {}
        }
    }
    if let (false, Some(row)) = (behind.is_empty(), row.as_object_mut()) {
        row.insert("blocks".into(), Value::Array(with_replayed_tail(blocks, &behind)));
    }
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

/// Applies `change` to the tool call of each block. A call that changes is never copied whole
/// first: it is the large part of a long turn.
fn map_blocks(blocks: &[Value], change: impl Fn(&Value) -> Option<Value>) -> Vec<Value> {
    let changed = |block: &Value| -> Option<Map<String, Value>> {
        let new = block.get("toolCall").filter(|c| truthy(c)).and_then(&change)?;
        let mut new = Some(new);
        Some(block.as_object()?.iter().map(|(key, value)| (key.clone(), if key == "toolCall" { new.take() } else { None }.unwrap_or_else(|| value.clone()))).collect())
    };
    blocks.iter().map(|block| changed(block).map_or_else(|| block.clone(), Value::Object)).collect()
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
            "blocks" => Some(map_blocks(&list, |c| with_tail(c, tails))),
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
    out.insert("blocks".into(), Value::Array(with_replayed_tail(blocks.to_vec(), &stream.replayed_tail)));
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
        let new = blocks.as_array().map(|b| map_blocks(b, |c| lean_finished(c, lean)));
        out.insert("blocks".into(), new.map(Value::Array).unwrap_or_else(|| blocks.clone()));
    }
    Value::Object(out)
}

/// The whole `stream:catchup` frame for one active stream.
pub fn build_stream_catchup_frame(session_key: &str, topic_id: Option<&str>, stream: &CatchupStream, partial: &Value, lean: &dyn LeanToolCall) -> Value {
    let lean_message = match &stream.replayed_blocks {
        Some(blocks) => json!({ "blocks": with_replayed_tail(map_blocks(blocks, |c| lean_finished(c, lean)), &stream.replayed_tail) }),
        None => lean_catchup_message(partial, lean),
    };
    let mut message = match stream.live_tool_tails.is_empty() {
        true => lean_message,
        false => with_live_tool_tails(&lean_message, &stream.live_tool_tails),
    };
    let mut out = Map::new();
    out.insert("type".into(), json!("stream:catchup"));
    out.insert("sessionKey".into(), json!(session_key));
    out.extend(topic_id.map(|t| ("topicId".to_string(), json!(t))));
    out.insert("messageId".into(), json!(stream.message_id));
    out.insert("content".into(), json!(stream.content));
    out.insert("thinking".into(), json!(stream.thinking));
    out.insert("isThinking".into(), json!(stream.is_thinking));
    for key in ["toolCalls", "blocks"] {
        out.extend(message.get_mut(key).map(|v| (key.to_string(), v.take())));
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
