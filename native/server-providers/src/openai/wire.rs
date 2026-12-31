//! `openai-wire.ts`: the request body and the SSE reader, with nobody's key.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Map, Value};

use crate::api::ToolArgs;

pub struct WireMessage<'a> {
    pub role: &'a str,
    pub content: &'a str,
}

#[derive(Default)]
pub struct BodyInput<'a> {
    pub model: &'a str,
    pub messages: Vec<WireMessage<'a>>,
    pub max_tokens: u64,
    pub stream: bool,
    /// Already in OpenAI function-calling shape.
    pub tools: Vec<Value>,
    pub include_usage: bool,
    pub legacy_max_tokens_field: bool,
}

/// The request body as text, the way `JSON.stringify` writes it.
pub fn build_chat_completion_body(input: BodyInput<'_>) -> String {
    let mut body = Map::new();
    body.insert("model".into(), input.model.into());
    let messages: Vec<Value> = input.messages.iter().map(|m| json!({ "role": m.role, "content": m.content })).collect();
    body.insert("messages".into(), messages.into());
    let field = if input.legacy_max_tokens_field { "max_tokens" } else { "max_completion_tokens" };
    body.insert(field.into(), input.max_tokens.into());
    if input.stream {
        body.insert("stream".into(), true.into());
        if input.include_usage {
            body.insert("stream_options".into(), json!({ "include_usage": true }));
        }
    }
    if !input.tools.is_empty() {
        body.insert("tools".into(), input.tools.into());
        body.insert("tool_choice".into(), "auto".into());
    }
    topics_server_core::js::stringify(&Value::Object(body))
}

/// `toOpenAIFunctions` (`browser-tools-adapters.ts`): Anthropic tools in
/// function-calling form.
pub fn to_openai_functions(tools: &[Value]) -> Vec<Value> {
    tools
        .iter()
        .map(|tool| {
            let mut function = Map::new();
            if let Some(name) = tool.get("name") {
                function.insert("name".into(), name.clone());
            }
            function.insert("description".into(), tool.get("description").filter(|d| !d.is_null()).cloned().unwrap_or_else(|| "".into()));
            if let Some(schema) = tool.get("input_schema") {
                function.insert("parameters".into(), schema.clone());
            }
            json!({ "type": "function", "function": function })
        })
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WireUsage {
    pub prompt_tokens: f64,
    pub completion_tokens: f64,
}

/// How a transport words an upstream failure.
#[derive(Debug, Clone)]
pub struct WireErrorVoice {
    pub invalid_key: String,
    pub rate_limited: String,
    pub generic: String,
    pub incomplete: String,
    pub truncated: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum WireEvent {
    Delta(String),
    ToolStart { id: String, name: String, args: ToolArgs },
    Usage(WireUsage),
}

fn usage_from(record: &Value) -> Option<WireUsage> {
    let usage = record.get("usage")?.as_object()?;
    let number = |key: &str| usage.get(key).and_then(Value::as_f64).unwrap_or(0.0);
    let found = WireUsage { prompt_tokens: number("prompt_tokens"), completion_tokens: number("completion_tokens") };
    (found.prompt_tokens != 0.0 || found.completion_tokens != 0.0).then_some(found)
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

#[derive(Default)]
struct ToolCall {
    id: String,
    name: String,
    args: String,
}

/// The stream reader, fed one network chunk at a time. A multi-byte character
/// split across chunks comes out whole, and a tool call whose arguments arrive
/// in pieces is emitted once, after the choice says it finished.
///
/// A callback in Bun is a [`WireEvent`] handed to `emit`; `wants_tools` and
/// `wants_usage` say which callbacks exist.
pub struct SseReader {
    voice: WireErrorVoice,
    wants_tools: bool,
    wants_usage: bool,
    /// Bytes of a character not yet complete.
    pending: Vec<u8>,
    at_start: bool,
    buffer: String,
    event_data: Vec<String>,
    done: bool,
    finished: bool,
    tool_calls: BTreeMap<u64, ToolCall>,
    emitted: BTreeSet<u64>,
}

impl SseReader {
    pub fn new(voice: WireErrorVoice, wants_tools: bool, wants_usage: bool) -> Self {
        Self {
            voice,
            wants_tools,
            wants_usage,
            pending: Vec::new(),
            at_start: true,
            buffer: String::new(),
            event_data: Vec::new(),
            done: false,
            finished: false,
            tool_calls: BTreeMap::new(),
            emitted: BTreeSet::new(),
        }
    }

    /// Did `[DONE]` arrive? Nothing after it is read.
    pub fn done(&self) -> bool {
        self.done
    }

    /// `TextDecoder` with `stream: true`.
    fn decode(&mut self, chunk: &[u8], last: bool) {
        self.pending.extend_from_slice(chunk);
        let mut rest = std::mem::take(&mut self.pending);
        let mut from = 0;
        let mut text = String::new();
        while from < rest.len() {
            match std::str::from_utf8(&rest[from..]) {
                Ok(valid) => {
                    text.push_str(valid);
                    from = rest.len();
                }
                Err(error) => {
                    let good = from + error.valid_up_to();
                    text.push_str(&String::from_utf8_lossy(&rest[from..good]));
                    match error.error_len() {
                        Some(bad) => {
                            text.push('\u{fffd}');
                            from = good + bad;
                        }
                        None => {
                            from = good;
                            break;
                        }
                    }
                }
            }
        }
        self.pending = rest.split_off(from);
        if last && !self.pending.is_empty() {
            self.pending.clear();
            text.push('\u{fffd}');
        }
        if self.at_start && !text.is_empty() {
            self.at_start = false;
            if let Some(stripped) = text.strip_prefix('\u{feff}') {
                text = stripped.to_string();
            }
        }
        self.buffer.push_str(&text);
    }

    pub fn feed(&mut self, chunk: &[u8], emit: &mut dyn FnMut(WireEvent)) -> Result<(), String> {
        self.decode(chunk, false);
        let buffer = std::mem::take(&mut self.buffer);
        let mut lines: Vec<&str> = buffer.split('\n').collect();
        self.buffer = lines.pop().unwrap_or("").to_string();
        for line in lines {
            self.line(line, emit)?;
            if self.done {
                break;
            }
        }
        Ok(())
    }

    /// The body ended: what is left is the last event.
    pub fn finish(&mut self, emit: &mut dyn FnMut(WireEvent)) -> Result<(), String> {
        if !self.done {
            self.decode(&[], true);
            let rest = std::mem::take(&mut self.buffer);
            if !rest.is_empty() {
                self.line(&rest, emit)?;
            }
            self.dispatch(emit)?;
        }
        if !self.done && !self.finished {
            return Err(self.voice.truncated.clone());
        }
        Ok(())
    }

    fn line(&mut self, value: &str, emit: &mut dyn FnMut(WireEvent)) -> Result<(), String> {
        let text = value.strip_suffix('\r').unwrap_or(value);
        if text.is_empty() {
            return self.dispatch(emit);
        }
        if let Some(data) = text.strip_prefix("data:") {
            self.event_data.push(data.strip_prefix(' ').unwrap_or(data).to_string());
        }
        Ok(())
    }

    fn dispatch(&mut self, emit: &mut dyn FnMut(WireEvent)) -> Result<(), String> {
        if self.event_data.is_empty() {
            return Ok(());
        }
        let payload = std::mem::take(&mut self.event_data).join("\n");
        if payload == "[DONE]" {
            self.done = true;
            return Ok(());
        }
        let event: Value = serde_json::from_str(&payload).map_err(|_| self.voice.incomplete.clone())?;
        if let Some(error) = event.get("error").filter(|e| truthy(e)) {
            let code = error.get("code").filter(|c| !c.is_null()).or_else(|| error.get("type"));
            return Err(match code.and_then(Value::as_str) {
                Some("invalid_api_key") => self.voice.invalid_key.clone(),
                Some("rate_limit_exceeded" | "insufficient_quota") => self.voice.rate_limited.clone(),
                _ => self.voice.generic.clone(),
            });
        }
        if self.wants_usage {
            if let Some(usage) = usage_from(&event) {
                emit(WireEvent::Usage(usage));
            }
        }
        let choice = event.get("choices").and_then(Value::as_array).and_then(|c| c.first()).filter(|c| c.is_object());
        let delta = choice.and_then(|c| c.get("delta"));
        for key in ["content", "refusal"] {
            if let Some(text) = delta.and_then(|d| d.get(key)).and_then(Value::as_str).filter(|t| !t.is_empty()) {
                emit(WireEvent::Delta(text.to_string()));
            }
        }
        if self.wants_tools {
            for call in delta.and_then(|d| d.get("tool_calls")).and_then(Value::as_array).into_iter().flatten() {
                let Some(index) = call.get("index").and_then(Value::as_f64) else { continue };
                if index < 0.0 || index.fract() != 0.0 {
                    continue;
                }
                let current = self.tool_calls.entry(index as u64).or_default();
                let function = call.get("function");
                if let Some(id) = call.get("id").and_then(Value::as_str) {
                    current.id = id.to_string();
                }
                if let Some(name) = function.and_then(|f| f.get("name")).and_then(Value::as_str) {
                    current.name.push_str(name);
                }
                if let Some(args) = function.and_then(|f| f.get("arguments")).and_then(Value::as_str) {
                    current.args.push_str(args);
                }
            }
        }
        if let Some(reason) = choice.and_then(|c| c.get("finish_reason")).and_then(Value::as_str) {
            self.finished = true;
            if reason == "tool_calls" && self.wants_tools {
                for (index, call) in &self.tool_calls {
                    if self.emitted.contains(index) {
                        continue;
                    }
                    let args = if call.args.is_empty() {
                        Some(Map::new())
                    } else {
                        match serde_json::from_str::<Value>(&call.args) {
                            Ok(Value::Object(map)) => Some(map),
                            // Incomplete arguments are reported, never run.
                            _ => None,
                        }
                    };
                    let Some(args) = args.filter(|_| !call.id.is_empty() && !call.name.is_empty()) else {
                        return Err(self.voice.incomplete.clone());
                    };
                    self.emitted.insert(*index);
                    emit(WireEvent::ToolStart { id: call.id.clone(), name: call.name.clone(), args });
                }
            }
        }
        Ok(())
    }
}

/// Why a stream could not be read to its end.
pub enum StreamFailure {
    /// The upstream said so, or its events were not readable.
    Wire(String),
    /// The connection broke.
    Transport(reqwest::Error),
}

/// `consumeChatCompletionStream`. Dropping the future releases the body.
pub async fn consume_chat_completion_stream(
    mut response: reqwest::Response,
    mut reader: SseReader,
    emit: &mut (dyn FnMut(WireEvent) + Send),
) -> Result<(), StreamFailure> {
    while !reader.done() {
        match response.chunk().await.map_err(StreamFailure::Transport)? {
            Some(chunk) => reader.feed(&chunk, emit).map_err(StreamFailure::Wire)?,
            None => break,
        }
    }
    reader.finish(emit).map_err(StreamFailure::Wire)
}

/// The non-streaming answer, reduced to the two things callers read.
pub fn read_completion_payload(data: &Value) -> (String, Option<WireUsage>) {
    let content = data
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|c| c.first())
        .and_then(|c| c.get("message"))
        .and_then(|m| m.get("content"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    (content, usage_from(data))
}

/// What Bun's `fetch` says when the request or its body fails.
pub fn transport_message(error: &reqwest::Error) -> String {
    if error.is_connect() {
        "ECONNREFUSED: Unable to connect. Is the computer able to access the url?".into()
    } else if error.is_timeout() {
        "The operation timed out.".into()
    } else {
        "ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()".into()
    }
}

/// The client every request leaves from.
pub(crate) fn http_client() -> reqwest::Client {
    // Fails only when the system has no usable TLS roots: the default client then reports it per request.
    crate::outbound_client::client_builder().build().unwrap_or_default()
}
