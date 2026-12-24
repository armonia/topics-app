//! `turn-journal.ts`, the reading half: one JSON line per `StreamHandler` event,
//! written by the turn host and folded back into a handler. The writing half
//! (`journalingHandler`) has no caller but tests: the host writes the journal.

use std::collections::HashSet;
use std::sync::Arc;

use serde_json::{json, Value};

use crate::api::StreamHandler;

/// What the reader learns from the lines it has folded so far.
#[derive(Debug, Clone, Default)]
pub struct JournalState {
    pub started: bool,
    /// The model from `start`, when the host wrote one.
    pub model: Option<String>,
    /// A terminal event was read: the turn is over, whatever the process does.
    pub terminal: Option<Value>,
    pub end: Option<Value>,
    /// Questions asked and not yet answered by a tool result.
    pub open_asks: HashSet<String>,
    /// Round usage seen, in order.
    pub rounds: u64,
    /// When the last request left, for the cache keep-alive.
    pub last_request_at: Option<i64>,
}

/// The terminal events: after one of these only `end` may follow.
pub fn is_terminal(event: &str) -> bool {
    matches!(event, "done" | "aborted" | "error")
}

/// Bytes to text across chunk boundaries (`StringDecoder`).
#[derive(Debug, Default)]
pub struct Utf8Chunks {
    held: Vec<u8>,
}

impl Utf8Chunks {
    pub fn push(&mut self, chunk: &[u8]) -> String {
        self.held.extend_from_slice(chunk);
        let mut out = String::new();
        let mut used = 0;
        for part in self.held.utf8_chunks() {
            out.push_str(part.valid());
            used += part.valid().len();
            let invalid = part.invalid();
            if invalid.is_empty() {
                continue;
            }
            // A character cut at the end of the chunk waits for the rest.
            let cut = used + invalid.len() == self.held.len() && std::str::from_utf8(invalid).is_err_and(|e| e.error_len().is_none());
            if cut {
                break;
            }
            out.push('\u{FFFD}');
            used += invalid.len();
        }
        self.held.drain(..used);
        out
    }
}

/// JavaScript truthiness of a JSON value.
pub(crate) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub type OnUsage = Arc<dyn Fn(&Value, Option<&str>) + Send + Sync>;
pub type OnEvent = Arc<dyn Fn(&Value) + Send + Sync>;
/// `detectUserInputRequest({ name, input })`.
pub type DetectAsk = Arc<dyn Fn(&str, &Value) -> Option<Value> + Send + Sync>;

/// Folds journal lines into a handler, keeping the running text so
/// `onTextDelta` gets the same `fullText` the loop gave the host.
pub struct JournalReader {
    pub state: JournalState,
    handler: Option<Arc<dyn StreamHandler>>,
    on_usage: Option<OnUsage>,
    on_event: Option<OnEvent>,
    detect: DetectAsk,
    decoder: Utf8Chunks,
    running: String,
    pending: String,
}

impl JournalReader {
    pub fn new(handler: Option<Arc<dyn StreamHandler>>, detect: DetectAsk, on_usage: Option<OnUsage>, on_event: Option<OnEvent>) -> Self {
        Self {
            state: JournalState::default(),
            handler,
            on_usage,
            on_event,
            detect,
            decoder: Utf8Chunks::default(),
            running: String::new(),
            pending: String::new(),
        }
    }

    /// Raw store bytes: the broker cuts chunks anywhere, inside a character too.
    pub fn push_bytes(&mut self, chunk: &[u8]) {
        let text = self.decoder.push(chunk);
        self.push(&text);
    }

    /// Partial lines wait for the rest.
    pub fn push(&mut self, chunk: &str) {
        self.pending.push_str(chunk);
        while let Some(at) = self.pending.find('\n') {
            let line: String = self.pending.drain(..=at).collect();
            let line = line.strip_suffix('\n').unwrap_or(&line);
            let Ok(event) = serde_json::from_str::<Value>(line) else { continue };
            if event["e"].is_string() {
                self.fold(event);
            }
        }
    }

    pub fn fold(&mut self, event: Value) {
        if let Some(on_event) = &self.on_event {
            on_event(&event);
        }
        let kind = event["e"].as_str().unwrap_or_default().to_string();
        let id = || event["id"].as_str().unwrap_or_default().to_string();
        match kind.as_str() {
            "start" => {
                self.state.started = true;
                self.state.model = event["model"].as_str().map(str::to_owned);
                return;
            }
            "req" => {
                self.state.last_request_at = event["at"].as_i64();
                self.running.clear();
                return;
            }
            "usage" => {
                self.state.rounds += 1;
                if let Some(on_usage) = &self.on_usage {
                    on_usage(&event["u"], self.state.model.as_deref());
                }
                return;
            }
            "end" => {
                self.state.end = Some(event);
                return;
            }
            "ask" => {
                self.state.open_asks.insert(id());
            }
            "tool_result" => {
                self.state.open_asks.remove(&id());
            }
            _ => {}
        }
        if is_terminal(&kind) {
            self.state.terminal = Some(event.clone());
        }
        self.deliver(&kind, &event);
    }

    fn deliver(&mut self, kind: &str, ev: &Value) {
        let Some(handler) = self.handler.clone() else { return };
        let at = |key: &str| ev.get(key).cloned().unwrap_or(Value::Null);
        let send = |name: &str, args: Vec<Value>| handler.event(name, args);
        match kind {
            "text" => {
                let delta = ev["d"].as_str().unwrap_or_default();
                match ev["f"].as_str() {
                    Some(full) => self.running = full.to_string(),
                    None => self.running.push_str(delta),
                }
                send("onTextDelta", vec![at("d"), self.running.clone().into()]);
            }
            "think" => send("onThinkingDelta", vec![at("d")]),
            "think_start" => send("onThinkingStart", vec![]),
            "think_end" => send("onThinkingEnd", vec![]),
            "tool_start" => send("onToolStart", vec![at("id"), at("name"), at("args")]),
            "tool_exec" => send("onToolExecStart", vec![at("id")]),
            "tool_update" => send("onToolUpdate", vec![at("id"), at("r")]),
            "tool_args" => {
                let update = if truthy(&ev["partial"]) { json!({ "partial": true }) } else { Value::Null };
                send("onToolArgsUpdate", vec![at("id"), at("args"), update]);
            }
            "tool_activity" => send("onToolActivity", vec![at("id")]),
            "retry" => send("onRetry", vec![at("info")]),
            "refused" => send("onRefused", vec![at("reason")]),
            "tool_result" => send("onToolResult", vec![at("id"), at("r"), at("err")]),
            "ask" => {
                // The host sends the raw input: the schema comes from the server's detector.
                let schema = match ev.get("schema").filter(|s| !s.is_null()) {
                    Some(schema) => Some(schema.clone()),
                    None => {
                        let input = ev.get("input").filter(|i| !i.is_null()).cloned().unwrap_or_else(|| json!({}));
                        (self.detect)(ev["name"].as_str().unwrap_or_default(), &input)
                    }
                };
                if let Some(schema) = schema.filter(truthy) {
                    send("onUserInputRequired", vec![at("id"), at("name"), schema]);
                }
            }
            "compaction" => send("onCompaction", vec![at("m")]),
            "done" => send("onDone", vec![at("m")]),
            "aborted" => send("onAborted", vec![at("m")]),
            "error" => send("onError", vec![at("msg")]),
            _ => {}
        }
    }
}
