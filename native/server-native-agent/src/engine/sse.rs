//! One round's stream of events, rebuilt into content blocks while the handler
//! is told what arrives (the body of `streamOnce`).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::Instant;

use serde_json::{json, Map, Value};

use super::retry::ApiError;
use super::text::{head_units, string_of, trim};
use crate::api::{Block, StreamHandler};
use crate::ports::EngineHost;

/// Until something of a call is on screen, its input is looked at this often.
const FIRST_LOOK_MS: u128 = 50;

/// The API's explanation next to a `stop_reason`; on a refusal it is the only
/// place the reason exists.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StopDetails {
    pub category: Option<String>,
    pub explanation: Option<String>,
}

/// The tally of one round or of a turn.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundUsage {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    /// The share of `cache_write` with a one-hour TTL: a subset, not an addend.
    #[serde(rename = "cacheWrite1h")]
    pub cache_write_1h: u64,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct RoundResult {
    pub blocks: Vec<Block>,
    pub stop_reason: Option<String>,
    pub stop_details: Option<StopDetails>,
    pub usage: RoundUsage,
}

/// A block out of the fields the API or the history spell it with.
pub fn block_from(fields: &Map<String, Value>) -> Block {
    let text = |key: &str| fields.get(key).and_then(Value::as_str).map(str::to_owned);
    Block {
        kind: text("type").unwrap_or_default(),
        text: text("text"),
        id: text("id"),
        name: text("name"),
        input: fields.get("input").map(|input| input.as_object().cloned().unwrap_or_default()),
        content: fields.get("content").cloned(),
        tool_use_id: text("tool_use_id"),
        is_error: fields.get("is_error").and_then(Value::as_bool),
        thinking: text("thinking"),
        signature: text("signature"),
        input_truncated: fields.get("inputTruncated").and_then(Value::as_bool),
        data: text("data"),
        tool_name: text("tool_name"),
    }
}

/// The text of the text blocks, in index order.
fn current_text(blocks: &BTreeMap<u64, Map<String, Value>>) -> String {
    blocks.values().filter(|b| b.get("type").is_some_and(|t| t == "text")).filter_map(|b| b.get("text")?.as_str()).collect()
}

fn append(block: &mut Map<String, Value>, key: &str, piece: Option<&Value>) {
    let mut so_far = match block.get(key) {
        None | Some(Value::Null) => String::new(),
        value => string_of(value),
    };
    so_far.push_str(&string_of(piece));
    block.insert(key.into(), so_far.into());
}

pub(crate) struct Stream<'a> {
    handler: &'a dyn StreamHandler,
    host: &'a dyn EngineHost,
    blocks: BTreeMap<u64, Map<String, Value>>,
    partial_json: HashMap<u64, String>,
    /// Per tool block: when its primary argument was last looked at, and what went out.
    partial_args: HashMap<u64, (Instant, Option<Map<String, Value>>)>,
    open_thinking: HashSet<u64>,
    /// Per text block, the bytes the handler was given: the handler is the only
    /// door to the stored row, so every text block is delivered whole.
    delivered: HashMap<u64, usize>,
    stop_reason: Option<String>,
    stop_details: Option<StopDetails>,
    usage: RoundUsage,
    /// Has anything reached the handler? A failure after it cannot be replayed.
    pub emitted: bool,
}

impl<'a> Stream<'a> {
    pub fn new(handler: &'a dyn StreamHandler, host: &'a dyn EngineHost) -> Self {
        Self {
            handler,
            host,
            blocks: BTreeMap::new(),
            partial_json: HashMap::new(),
            partial_args: HashMap::new(),
            open_thinking: HashSet::new(),
            delivered: HashMap::new(),
            stop_reason: None,
            stop_details: None,
            usage: RoundUsage::default(),
            emitted: false,
        }
    }

    fn text_delta(&self, delta: Value) {
        let full = current_text(&self.blocks);
        self.handler.event("onTextDelta", vec![delta, full.into()]);
    }

    fn deliver_text(&mut self, index: u64) {
        let Some(block) = self.blocks.get(&index).filter(|b| b.get("type").is_some_and(|t| t == "text")) else { return };
        let text = block.get("text").and_then(Value::as_str).unwrap_or_default();
        let sent = self.delivered.get(&index).copied().unwrap_or(0);
        let Some(rest) = text.get(sent..).filter(|rest| !rest.is_empty()) else { return };
        let rest = Value::from(rest);
        self.delivered.insert(index, text.len());
        self.text_delta(rest);
    }

    /// One line of the stream; only `data:` lines matter.
    pub fn line(&mut self, line: &str) -> Result<(), ApiError> {
        let Some(payload) = trim(line).strip_prefix("data:").map(trim) else { return Ok(()) };
        if payload.is_empty() || payload == "[DONE]" {
            return Ok(());
        }
        let Ok(event) = serde_json::from_str::<Value>(payload) else { return Ok(()) };
        let index = event["index"].as_u64();
        match event["type"].as_str().unwrap_or_default() {
            "message_start" => {
                let usage = &event["message"]["usage"];
                let count = |v: &Value| v.as_f64().unwrap_or(0.0) as u64;
                self.usage.input += count(&usage["input_tokens"]);
                self.usage.cache_read += count(&usage["cache_read_input_tokens"]);
                self.usage.cache_write += count(&usage["cache_creation_input_tokens"]);
                self.usage.cache_write_1h += count(&usage["cache_creation"]["ephemeral_1h_input_tokens"]);
            }
            "content_block_start" => self.block_start(index, &event["content_block"]),
            "content_block_delta" => self.block_delta(index, &event["delta"]),
            "content_block_stop" => self.block_stop(index),
            "message_delta" => {
                if let Some(reason) = event["delta"]["stop_reason"].as_str() {
                    self.stop_reason = Some(reason.to_string());
                }
                if let Some(details) = event["delta"]["stop_details"].as_object() {
                    let text = |key: &str| details.get(key).and_then(Value::as_str).map(str::to_owned);
                    self.stop_details = Some(StopDetails { category: text("category"), explanation: text("explanation") });
                }
                self.usage.output += event["usage"]["output_tokens"].as_f64().unwrap_or(0.0) as u64;
            }
            // An overload can come inside a 200, as the first event.
            "error" => {
                let error = &event["error"];
                let kind = match &error["type"] {
                    Value::Null => "unknown".to_string(),
                    kind => string_of(Some(kind)),
                };
                return Err(ApiError::Stream {
                    message: format!("stream error: {}", head_units(&topics_server_core::js::stringify(error), 200)),
                    error_type: kind,
                    emitted: self.emitted,
                });
            }
            _ => {}
        }
        Ok(())
    }

    fn block_start(&mut self, index: Option<u64>, content: &Value) {
        self.emitted = true;
        let mut block = content.as_object().cloned().unwrap_or_default();
        let kind = block.get("type").and_then(Value::as_str).unwrap_or_default().to_string();
        // Scaffolding only where it accumulates: the API refuses a stray `text`
        // or `input` on a thinking block.
        let default = match kind.as_str() {
            "text" => Some(("text", json!(""))),
            "tool_use" => Some(("input", json!({}))),
            _ => None,
        };
        if let Some((key, value)) = default {
            if block.get(key).is_none_or(Value::is_null) {
                block.insert(key.into(), value);
            }
        }
        let (id, name) = (block.get("id").cloned(), block.get("name").cloned());
        if let Some(index) = index {
            self.blocks.insert(index, block);
        }
        if kind == "tool_use" {
            if let Some(index) = index {
                self.partial_json.insert(index, String::new());
            }
            let args = vec![id.unwrap_or(Value::Null), name.unwrap_or(Value::Null), json!({})];
            self.handler.event("onToolStart", args);
        }
        if let Some(index) = index {
            self.deliver_text(index);
        }
    }

    fn block_delta(&mut self, index: Option<u64>, delta: &Value) {
        let block = index.and_then(|i| self.blocks.get_mut(&i));
        match delta["type"].as_str().unwrap_or_default() {
            "text_delta" => match (block, index) {
                (Some(block), Some(index)) => {
                    append(block, "text", delta.get("text"));
                    self.deliver_text(index);
                }
                _ => self.text_delta(delta["text"].clone()),
            },
            "thinking_delta" => {
                if let Some(block) = block {
                    append(block, "thinking", delta.get("thinking"));
                }
                // The first text of thought opens the reasoning row.
                let has_text = delta["thinking"].as_str().is_some_and(|t| !t.is_empty());
                if has_text && index.is_some_and(|i| self.open_thinking.insert(i)) {
                    self.handler.event("onThinkingStart", Vec::new());
                }
                self.handler.event("onThinkingDelta", vec![delta["thinking"].clone()]);
            }
            "signature_delta" => {
                if let Some(block) = block {
                    append(block, "signature", delta.get("signature"));
                }
            }
            "input_json_delta" => {
                let name = block.as_ref().and_then(|b| b.get("name")?.as_str()).unwrap_or_default().to_owned();
                let id = block.and_then(|b| b.get("id")?.as_str()).filter(|id| !id.is_empty()).map(str::to_owned);
                let Some(index) = index else { return };
                // Fragments are concatenated; parsing happens at the block's end.
                let buffer = self.partial_json.entry(index).or_default();
                buffer.push_str(&string_of(delta.get("partial_json")));
                let Some(id) = id else { return };
                // A byte arriving is a sign of life for the route's watchdog.
                self.handler.event("onToolActivity", vec![id.clone().into()]);
                let now = Instant::now();
                let seen = self.partial_args.get(&index);
                // Every look sends the whole argument again: a long one is looked at less often, 20 KB/s at most.
                let shown: usize = seen.and_then(|(_, args)| args.as_ref()).into_iter().flat_map(Map::values).filter_map(Value::as_str).map(str::len).sum();
                let pace = u128::from(self.host.partial_args_emit_ms());
                let nothing_shown = seen.is_none_or(|(_, args)| args.is_none());
                let every = if nothing_shown { pace.min(FIRST_LOOK_MS) } else { pace.max((shown / 20) as u128) };
                if seen.is_some_and(|(at, _)| now.duration_since(*at).as_millis() < every) {
                    return;
                }
                let last = seen.and_then(|(_, args)| args.clone());
                let args = self.host.extract_partial_tool_args(&name, buffer);
                self.partial_args.insert(index, (now, args.clone().or_else(|| last.clone())));
                // The command, or the file, shows while it is being written.
                if let Some(args) = args.filter(|args| Some(args) != last.as_ref()) {
                    self.handler.event("onToolArgsUpdate", vec![id.into(), Value::Object(args), json!({ "partial": true })]);
                }
            }
            _ => {}
        }
    }

    fn block_stop(&mut self, index: Option<u64>) {
        let Some(index) = index else { return };
        if self.open_thinking.remove(&index) {
            self.handler.event("onThinkingEnd", Vec::new());
        }
        self.deliver_text(index);
        if !self.blocks.contains_key(&index) {
            return;
        }
        let Some(raw) = self.partial_json.remove(&index) else { return };
        self.partial_args.remove(&index);
        let Some(block) = self.blocks.get_mut(&index) else { return };
        // Arguments cut by the output cap are reported, not passed off as `{}`.
        let parsed = if raw.is_empty() { Ok(json!({})) } else { serde_json::from_str::<Value>(&raw) };
        let input = match parsed {
            Ok(input) => input,
            Err(_) => {
                eprintln!(
                    "[agent-loop] argomenti troncati per il tool {} ({} byte non leggibili): il giro e' stato tagliato a meta' della chiamata", // allow-italian: server log, not UI
                    block.get("name").and_then(Value::as_str).unwrap_or("?"),
                    super::text::len16(&raw)
                );
                block.insert("inputTruncated".into(), true.into());
                json!({})
            }
        };
        block.insert("input".into(), input.clone());
        let id = block.get("id").cloned().unwrap_or(Value::Null);
        self.handler.event("onToolArgsUpdate", vec![id, input]);
    }

    /// A stream that ended without closing a text block still owes its text.
    pub fn finish(mut self) -> RoundResult {
        let indexes: Vec<u64> = self.blocks.keys().copied().collect();
        for index in indexes {
            self.deliver_text(index);
        }
        RoundResult {
            blocks: self.blocks.values().map(block_from).collect(),
            stop_reason: self.stop_reason,
            stop_details: self.stop_details,
            usage: self.usage,
        }
    }
}
