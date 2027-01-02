//! The SSE consumer of the HTTP gateway, shared by chat and edit
//! (`server/lib/gateway-sse-consumer.ts`).

use std::time::Duration;

use serde_json::{json, Map, Value};
use topics_server_core::js;
use tokio::sync::watch;

use crate::ports::{ChunkSource, GatewayHost, MessageUpdate};
use crate::pty_activity::js_trim;

const INACTIVITY_TIMEOUT: Duration = Duration::from_secs(60);
const DEFAULT_SAVE_INTERVAL: u64 = 10;

pub struct GatewayOptions {
    pub session_key: String,
    pub topic_id: Option<String>,
    pub partial_message_id: String,
    /// Content chunks between intermediate saves.
    pub save_interval: u64,
    pub now: fn() -> i64,
}

impl GatewayOptions {
    pub fn new(session_key: &str, topic_id: Option<&str>, partial_message_id: &str) -> Self {
        Self {
            session_key: session_key.into(),
            topic_id: topic_id.map(str::to_string),
            partial_message_id: partial_message_id.into(),
            save_interval: DEFAULT_SAVE_INTERVAL,
            now: js::now_ms,
        }
    }
}

pub struct GatewaySseProcessor<H: GatewayHost> {
    pub host: H,
    options: GatewayOptions,
    pub content: String,
    pub thinking: String,
    pub in_thinking: bool,
    pub chunk_count: u64,
    last_save: u64,
    upstream_error: Option<String>,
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

/// `value[0]` of an array or an object.
fn first(value: &Value) -> Option<&Value> {
    value.as_array().map_or_else(|| value.get("0"), |a| a.first())
}

fn without_tags(text: &str) -> String {
    text.replace("<thinking>", "").replace("</thinking>", "")
}

impl<H: GatewayHost> GatewaySseProcessor<H> {
    pub fn new(host: H, options: GatewayOptions) -> Self {
        Self { host, options, content: String::new(), thinking: String::new(), in_thinking: false, chunk_count: 0, last_save: 0, upstream_error: None }
    }

    /// A piece and the place it ends at in its row: `ChatStream::piece` of the chat says why.
    fn piece(&self, kind: &str, text: String, so_far: &str) -> Value {
        let end = so_far.chars().map(char::len_utf16).sum::<usize>();
        self.frame(kind, vec![("content", text.into()), ("messageId", self.options.partial_message_id.clone().into()), ("end", end.into())])
    }

    /// A frame with `topicId`, left out when there is no topic.
    fn frame(&self, kind: &str, rest: Vec<(&str, Value)>) -> Value {
        let mut map = Map::new();
        map.insert("type".into(), kind.into());
        map.insert("sessionKey".into(), self.options.session_key.clone().into());
        if let Some(topic) = &self.options.topic_id {
            map.insert("topicId".into(), topic.clone().into());
        }
        map.extend(rest.into_iter().map(|(k, v)| (k.to_string(), v)));
        Value::Object(map)
    }

    fn publish(&mut self, frame: Value) {
        match self.options.topic_id.as_deref().filter(|t| !t.is_empty()) {
            Some(topic) => self.host.broadcast_to_topic_subscribers(topic, frame),
            None => self.host.broadcast_to_all(frame),
        }
    }

    fn save(&mut self, end_reason: Option<&'static str>) {
        let update = MessageUpdate { content: self.content.clone(), thinking: (!self.thinking.is_empty()).then(|| self.thinking.clone()), end_reason };
        self.host.update_last_message(&self.options.session_key, update, &self.options.partial_message_id);
    }

    pub fn process_line(&mut self, line: &str) {
        let Some(data) = line.strip_prefix("data: ").map(js_trim) else { return };
        if data == "[DONE]" {
            let empty = js_trim(&self.content).is_empty();
            if let Some(error) = &self.upstream_error {
                self.content = if empty { error.clone() } else { format!("{}\n\n{error}", self.content) };
            } else if empty {
                self.content = "\u{26a0}\u{fe0f} No response received. The AI service may be overloaded. Please try again.".into();
            }
            let failed = empty || self.upstream_error.is_some();
            self.save(Some(if failed { "error" } else { "done" }));
            self.host.end_stream(&self.options.session_key);
            self.host.on_done(&self.options.partial_message_id);
            return;
        }
        // A malformed frame is skipped silently.
        if let Ok(parsed) = serde_json::from_str::<Value>(data) {
            self.process_frame(&parsed);
        }
    }

    /// `None` where Bun's code would have thrown, which drops the rest of the frame.
    fn process_frame(&mut self, parsed: &Value) -> Option<()> {
        if parsed.is_null() {
            return None;
        }
        if let Some(message) = parsed.get("error").and_then(|e| e.get("message")).and_then(Value::as_str) {
            if !js_trim(message).is_empty() {
                self.upstream_error = Some(js_trim(message).to_string());
            }
        }
        let delta = parsed.get("choices").and_then(first).and_then(|c| c.get("delta"))?;

        if let Some(content) = delta.get("content").filter(|c| truthy(c)) {
            let content = content.as_str()?;
            if content.contains("<thinking>") {
                self.in_thinking = true;
                let frame = self.frame("stream:thinking_start", vec![]);
                self.host.broadcast_to_all(frame);
            }
            if content.contains("</thinking>") {
                self.in_thinking = false;
                let frame = self.frame("stream:thinking_end", vec![]);
                self.host.broadcast_to_all(frame);
            }
            let cleaned = without_tags(content);
            if self.in_thinking {
                self.thinking.push_str(&cleaned);
                self.host.update_stream_content(&self.options.session_key, &self.content, &self.thinking);
                let frame = self.piece("stream:thinking_chunk", cleaned, &self.thinking);
                self.publish(frame);
            } else if !cleaned.is_empty() {
                self.content.push_str(&cleaned);
                self.host.update_stream_content(&self.options.session_key, &self.content, &self.thinking);
                let frame = self.piece("stream:content_chunk", cleaned, &self.content);
                self.publish(frame);
            } else {
                self.host.update_stream_content(&self.options.session_key, &self.content, &self.thinking);
            }
            self.chunk_count += 1;
            if self.chunk_count - self.last_save >= self.options.save_interval {
                self.last_save = self.chunk_count;
                self.save(None);
            }
        }

        if let Some(calls) = delta.get("tool_calls").filter(|c| truthy(c)) {
            let calls = match calls {
                Value::Array(a) => a.as_slice(),
                Value::String(_) => &[],
                _ => return None,
            };
            for call in calls {
                if call.is_null() {
                    return None;
                }
                let Some(function) = call.get("function") else { continue };
                let Some(name) = function.get("name").filter(|n| truthy(n)) else { continue };
                let args = match function.get("arguments").filter(|a| truthy(a)) {
                    Some(Value::String(text)) => serde_json::from_str::<Value>(text).ok()?,
                    Some(n @ Value::Number(_)) => n.clone(),
                    Some(Value::Bool(b)) => Value::Bool(*b),
                    Some(_) => return None,
                    None => json!({}),
                };
                let id = call.get("id").filter(|i| !i.is_null()).cloned().unwrap_or_else(|| format!("tool-{}", (self.options.now)()).into());
                let offset = self.content.encode_utf16().count();
                let tool_call = json!({ "id": id, "name": name, "args": args, "status": "running", "contentOffset": offset });
                self.host.add_tool_call(&self.options.session_key, &tool_call, &self.options.partial_message_id);
                let frame = self.frame("stream:tool_call", vec![("toolCall", tool_call)]);
                self.publish(frame);
                let payload = json!({ "choices": [{ "index": 0, "delta": { "tool_calls": [{
                    "id": id, "function": { "name": name, "arguments": js::stringify(&args) }, "contentOffset": offset,
                }] } }] });
                if !self.host.is_client_disconnected() {
                    self.host.write_extra(&format!("data: {}\n\n", js::stringify(&payload)));
                }
            }
        }

        if let Some(done) = delta.get("tool_result").filter(|r| truthy(r)) {
            if let Some(id) = done.get("id").filter(|i| truthy(i)) {
                let result = done.get("result");
                let stored = result.filter(|r| !r.is_null()).cloned().unwrap_or_else(|| "completed".into());
                let status = done.get("status").filter(|s| !s.is_null()).cloned().unwrap_or_else(|| "success".into());
                self.host.update_tool_call_result(&self.options.session_key, id, &stored, &self.options.partial_message_id);
                let mut rest = vec![("toolCallId", id.clone()), ("status", status.clone())];
                let mut inner = Map::from_iter([("id".to_string(), id.clone()), ("status".to_string(), status)]);
                if let Some(result) = result {
                    rest.push(("result", result.clone()));
                    inner.insert("result".into(), result.clone());
                }
                let frame = self.frame("stream:tool_result", rest);
                self.publish(frame);
                let payload = json!({ "choices": [{ "index": 0, "delta": { "tool_result": inner } }] });
                if !self.host.is_client_disconnected() {
                    self.host.write_extra(&format!("data: {}\n\n", js::stringify(&payload)));
                }
            }
        }
        Some(())
    }

    /// Reads the gateway body to its end. A `true` on `abort` cancels the read,
    /// which ends it as a hang-up does: Bun's timeout sentence is never shown.
    pub async fn consume_gateway<S: ChunkSource>(&mut self, mut body: S, abort: watch::Sender<bool>) {
        let mut aborted = abort.subscribe();
        let mut decoder = Utf8Stream::default();
        let mut buffer = String::new();
        let mut silent_since = tokio::time::Instant::now();
        let failure = loop {
            let chunk = tokio::select! {
                biased;
                _ = async { let _ = aborted.wait_for(|a| *a).await; } => break None,
                _ = tokio::time::sleep_until(silent_since + INACTIVITY_TIMEOUT) => {
                    let _ = abort.send(true);
                    break None;
                }
                chunk = body.next_chunk() => chunk,
            };
            let chunk = match chunk {
                Ok(Some(chunk)) => chunk,
                Ok(None) => break None,
                Err(error) => break Some(error),
            };
            silent_since = tokio::time::Instant::now();
            if let Err(error) = self.host.forward_to_client(&chunk).await {
                break Some(error);
            }
            decoder.push(&chunk, &mut buffer);
            while let Some(at) = buffer.find('\n') {
                let line: String = buffer.drain(..=at).collect();
                self.process_line(&line[..at]);
            }
        };
        match failure {
            None => {
                if !js_trim(&buffer).is_empty() {
                    self.process_line(&buffer);
                }
            }
            Some(_) => self.fail(*abort.borrow()),
        }
        // A client that cannot be closed does not leave the row open.
        let _ = self.host.close_client().await;
        if self.host.is_streaming(&self.options.session_key) {
            // No `[DONE]` came: the read failed or the gateway hung up.
            self.save(Some("error"));
            self.host.end_stream(&self.options.session_key);
            let frame = self.frame("stream:end", vec![("messageId", self.options.partial_message_id.clone().into())]);
            self.host.broadcast_to_all(frame);
            self.host.on_stream_end();
        }
    }

    fn fail(&mut self, aborted: bool) {
        let message = if aborted { "Response timed out. Please try again." } else { "Connection lost during response. Please try again." };
        if js_trim(&self.content).is_empty() {
            self.content = format!("\u{26a0}\u{fe0f} {message}");
        } else {
            self.content.push_str(&format!("\n\n---\n*\u{26a0}\u{fe0f} {message}*"));
        }
        let frame = json!({ "choices": [{ "index": 0, "delta": { "content": format!("\n\n\u{26a0}\u{fe0f} {message}") }, "finish_reason": "stop" }] });
        if !self.host.is_client_disconnected() {
            self.host.write_extra(&format!("data: {}\n\ndata: [DONE]\n\n", js::stringify(&frame)));
        }
    }
}

/// `TextDecoder` in stream mode: a split character waits for its bytes, a
/// leading BOM is dropped.
#[derive(Default)]
struct Utf8Stream {
    pending: Vec<u8>,
    started: bool,
}

impl Utf8Stream {
    fn push(&mut self, chunk: &[u8], out: &mut String) {
        self.pending.extend_from_slice(chunk);
        let bytes = std::mem::take(&mut self.pending);
        let mut text = String::new();
        let mut rest = bytes.as_slice();
        loop {
            match std::str::from_utf8(rest) {
                Ok(valid) => {
                    text.push_str(valid);
                    break;
                }
                Err(error) => {
                    let (valid, after) = rest.split_at(error.valid_up_to());
                    text.push_str(&String::from_utf8_lossy(valid));
                    match error.error_len() {
                        Some(n) => {
                            text.push('\u{fffd}');
                            rest = &after[n..];
                        }
                        None => {
                            self.pending = after.to_vec();
                            break;
                        }
                    }
                }
            }
        }
        if !self.started && !text.is_empty() {
            self.started = true;
            if let Some(stripped) = text.strip_prefix('\u{feff}') {
                out.push_str(stripped);
                return;
            }
        }
        out.push_str(&text);
    }
}
