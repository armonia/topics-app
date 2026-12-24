//! `ClaudeProvider` (`providers/claude.ts`): streaming chat, SSE and completions
//! against the Anthropic API, plus the parts of `@anthropic-ai/sdk` it relies on
//! (retries, error messages, the event stream). The bytes travel through
//! [`AnthropicHttp`].

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::sync::{mpsc, watch};
use topics_server_core::js::stringify;

use super::js;
use crate::api::{Error, Sink, StreamEvent};
use crate::ports::provider::{AnthropicHttp, ClaudeSettings, HttpBody, HttpError, HttpRequest, HttpResponse, PromptShaping};

const DEFAULT_MODEL: &str = "claude-sonnet-4-6";
const DEFAULT_MAX_TOKENS: f64 = 16384.0;
const LEGACY_THINKING_BUDGET: f64 = 8000.0;

/// What the picker shows without a key; the first one leads.
const KNOWN_MODELS: [&str; 8] = [
    "claude-sonnet-4-6",
    "claude-opus-4-8",
    "claude-opus-4-7",
    "claude-opus-4-6",
    "claude-haiku-5-5",
    "claude-haiku-4-5",
    "claude-sonnet-4-5",
    "claude-opus-4-5",
];

pub const NAME: &str = "claude";
pub const CAPABILITIES: [&str; 3] = ["streaming", "thinking", "history"];
pub const CONTEXT_STRATEGY: &str = "history-aware";

/// Output ceiling of a non-streaming request, where the SDK has one.
const NONSTREAMING_LIMITED: [&str; 8] = [
    "claude-opus-4-20250514",
    "claude-opus-4-0",
    "claude-4-opus-20250514",
    "anthropic.claude-opus-4-20250514-v1:0",
    "claude-opus-4@20250514",
    "claude-opus-4-1-20250805",
    "anthropic.claude-opus-4-1-20250805-v1:0",
    "claude-opus-4-1@20250805",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CompletionOptions {
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub user_facing: bool,
    pub timeout_ms: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionUsage {
    pub prompt_tokens: f64,
    pub completion_tokens: f64,
    pub cache_read_tokens: f64,
    pub cache_creation_tokens: f64,
    pub cache_creation1h_tokens: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CompletionResult {
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<CompletionUsage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// `ClaudeProviderConfig`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ApiConfig {
    pub api_key: Option<String>,
    pub model: Option<String>,
    pub max_tokens: Option<f64>,
}

/// The variables the SDK reads by itself.
#[derive(Debug, Clone, Default)]
pub struct SdkEnv {
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub auth_token: Option<String>,
}

impl SdkEnv {
    pub fn from_env() -> Self {
        let read = |name| std::env::var(name).ok().map(|v| js::trim(&v).to_owned()).filter(|v| !v.is_empty());
        Self { base_url: read("ANTHROPIC_BASE_URL"), api_key: read("ANTHROPIC_API_KEY"), auth_token: read("ANTHROPIC_AUTH_TOKEN") }
    }
}

#[derive(Clone)]
pub struct ApiDeps {
    pub http: Arc<dyn AnthropicHttp>,
    pub settings: Arc<dyn ClaudeSettings>,
    pub shaping: Arc<dyn PromptShaping>,
    pub env: SdkEnv,
}

/// The options of `sendChat`. `tools` are Anthropic `Tool` objects.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct ApiSendOptions {
    pub model: Option<String>,
    pub history: Vec<ChatMessage>,
    pub tools: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Requirement {
    pub key: &'static str,
    pub label: &'static str,
    pub present: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<&'static str>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    pub name: &'static str,
    /// `ready`, `unavailable` or `error`.
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub models_count: Option<usize>,
    pub requirements: Vec<Requirement>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

/// True once the turn is cancelled.
pub type Abort = watch::Receiver<bool>;

/// Never returns for a signal nobody can raise any more.
async fn aborted(signal: &mut Abort) {
    if signal.wait_for(|v| *v).await.is_err() {
        std::future::pending::<()>().await;
    }
}

/// In-flight runs, so `abort(session)` stops only that session's
/// (`providers/run-registry.ts`).
#[derive(Default)]
struct Runs(HashMap<String, (String, watch::Sender<bool>)>);

struct State {
    config: ApiConfig,
    started: bool,
    runs: Runs,
}

pub struct ClaudeApiProvider {
    state: Mutex<State>,
    deps: ApiDeps,
}

/// A failure with the SDK's message; `Aborted` is the caller's own cancel.
enum Failure {
    Aborted,
    Message(String),
}

impl Failure {
    fn message(self) -> String {
        match self {
            Failure::Aborted => "Request was aborted.".into(),
            Failure::Message(m) => m,
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A JavaScript number in a request body (`NaN` is `null`).
fn number_value(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9e15 {
        Value::from(n as i64)
    } else {
        Value::from(n)
    }
}

fn header<'a>(response: &'a HttpResponse, name: &str) -> Option<&'a str> {
    response.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
}

/// `parseFloat`.
fn parse_float(text: &str) -> Option<f64> {
    let found = Regex::new(r"^\s*[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?").ok()?.find(text)?.as_str().trim_start();
    found.parse().ok()
}

/// How long the SDK waits before trying again.
fn retry_delay(response: Option<&HttpResponse>, retries_done: u32) -> Duration {
    let mut millis = response.and_then(|r| header(r, "retry-after-ms")).and_then(parse_float);
    if let Some(after) = response.and_then(|r| header(r, "retry-after")).filter(|_| millis.is_none_or(|m| m == 0.0)) {
        millis = Some(match parse_float(after) {
            Some(seconds) => seconds * 1000.0,
            None => chrono::DateTime::parse_from_rfc2822(after).map_or(0.0, |d| (d.timestamp_millis() - topics_server_core::js::now_ms()) as f64),
        });
    }
    let millis = millis.unwrap_or_else(|| {
        let random = f64::from(uuid::Uuid::new_v4().as_bytes()[0]) / 256.0;
        (0.5 * f64::from(1u32 << retries_done.min(4))).min(8.0) * (1.0 - random * 0.25) * 1000.0
    });
    Duration::from_millis(millis.max(0.0).min(f64::from(i32::MAX)) as u64)
}

async fn read_text(mut body: Box<dyn HttpBody>) -> Result<String, HttpError> {
    let mut bytes = Vec::new();
    while let Some(chunk) = body.chunk().await? {
        bytes.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// `APIError.makeMessage`.
fn api_message(status: Option<u16>, error: Option<&Value>, fallback: Option<String>) -> String {
    let message = match error {
        Some(e) if e.get("message").is_some_and(js::truthy) => Some(match &e["message"] {
            Value::String(s) => s.clone(),
            other => stringify(other),
        }),
        Some(e) if js::truthy(e) => Some(stringify(e)),
        _ => fallback,
    }
    .filter(|m| !m.is_empty());
    match (status, message) {
        (Some(status), Some(m)) => format!("{status} {m}"),
        (Some(status), None) => format!("{status} status code (no body)"),
        (None, Some(m)) => m,
        (None, None) => "(no status code or body)".into(),
    }
}

/// The event names whose data the SDK parses.
const STREAM_EVENTS: [&str; 8] = [
    "completion",
    "message",
    "message_start",
    "message_delta",
    "message_stop",
    "content_block_start",
    "content_block_delta",
    "content_block_stop",
];

/// The server-sent events of a streamed message, in the order the SDK checks.
struct MessageStream {
    body: Box<dyn HttpBody>,
    buffer: Vec<u8>,
    at_end: bool,
    name: Option<String>,
    data: Vec<String>,
    started: bool,
}

impl MessageStream {
    fn new(body: Box<dyn HttpBody>) -> Self {
        Self { body, buffer: Vec::new(), at_end: false, name: None, data: Vec::new(), started: false }
    }

    /// The next line: `\n`, `\r\n` or `\r` end one.
    async fn line(&mut self) -> Result<Option<String>, HttpError> {
        loop {
            if let Some(at) = self.buffer.iter().position(|b| matches!(b, b'\n' | b'\r')) {
                let carriage = self.buffer[at] == b'\r';
                // A `\r` at the edge of a chunk may still get its `\n`.
                if !carriage || at + 1 < self.buffer.len() || self.at_end {
                    let line = String::from_utf8_lossy(&self.buffer[..at]).into_owned();
                    let width = if carriage && self.buffer.get(at + 1) == Some(&b'\n') { 2 } else { 1 };
                    self.buffer.drain(..at + width);
                    return Ok(Some(line));
                }
            }
            if self.at_end {
                if self.buffer.is_empty() {
                    return Ok(None);
                }
                return Ok(Some(String::from_utf8_lossy(&std::mem::take(&mut self.buffer)).into_owned()));
            }
            match self.body.chunk().await? {
                Some(chunk) => self.buffer.extend_from_slice(&chunk),
                None => self.at_end = true,
            }
        }
    }

    /// The next message event, `None` at a clean end.
    async fn next(&mut self) -> Result<Option<Value>, Failure> {
        loop {
            let line = self.line().await.map_err(|e| match e {
                HttpError::Timeout => Failure::Message("Request timed out.".into()),
                HttpError::Network(m) => Failure::Message(m),
            })?;
            let Some(line) = line else {
                return if self.started { Ok(None) } else { Err(Failure::Message("request ended without sending any chunks".into())) };
            };
            if !line.is_empty() {
                if !line.starts_with(':') {
                    let (field, value) = line.split_once(':').unwrap_or((&line, ""));
                    let value = value.strip_prefix(' ').unwrap_or(value);
                    match field {
                        "event" => self.name = Some(value.to_owned()),
                        "data" => self.data.push(value.to_owned()),
                        _ => {}
                    }
                }
                continue;
            }
            let name = self.name.take().unwrap_or_default();
            let data = std::mem::take(&mut self.data).join("\n");
            if name == "error" {
                let body = serde_json::from_str::<Value>(&data).unwrap_or(Value::String(data));
                return Err(Failure::Message(api_message(None, Some(&body), None)));
            }
            if !STREAM_EVENTS.contains(&name.as_str()) {
                continue;
            }
            let event: Value = serde_json::from_str(&data).map_err(|e| Failure::Message(e.to_string()))?;
            let kind = event["type"].as_str().unwrap_or("undefined");
            if kind == "message_start" {
                if self.started {
                    return Err(Failure::Message(format!("Unexpected event order, got {kind} before receiving \"message_stop\"")));
                }
                self.started = true;
            } else if !self.started {
                return Err(Failure::Message(format!("Unexpected event order, got {kind} before \"message_start\"")));
            }
            return Ok(Some(event));
        }
    }
}

fn split_system(messages: &[ChatMessage]) -> (Option<String>, Vec<ChatMessage>) {
    let system: Vec<&str> = messages.iter().filter(|m| m.role == "system").map(|m| m.content.as_str()).collect();
    let rest = messages.iter().filter(|m| m.role != "system").cloned().collect();
    ((!system.is_empty()).then(|| system.join("\n\n")), rest)
}

impl ClaudeApiProvider {
    pub fn new(config: ApiConfig, deps: ApiDeps) -> Self {
        Self { state: Mutex::new(State { config, started: false, runs: Runs::default() }), deps }
    }

    pub fn default_model(&self) -> String {
        self.deps.settings.claude_model().or_else(|| lock(&self.state).config.model.clone()).unwrap_or_else(|| DEFAULT_MODEL.into())
    }

    /// The model `complete` runs.
    pub fn completion_model(&self, options: &CompletionOptions) -> String {
        options.model.clone().unwrap_or_else(|| self.default_model())
    }

    pub fn update_config(&self, config: ApiConfig) {
        let mut state = lock(&self.state);
        state.config = config;
        state.started = true;
    }

    /// Started and with a key: a keyless provider must not look ready.
    pub fn connected(&self) -> bool {
        let state = lock(&self.state);
        state.started && state.config.api_key.as_deref().is_some_and(|k| !k.is_empty())
    }

    pub fn start(&self) {
        lock(&self.state).started = true;
    }

    pub fn stop(&self) {
        let mut state = lock(&self.state);
        for (_, (_, signal)) in state.runs.0.drain() {
            signal.send_replace(true);
        }
        state.started = false;
    }

    /// Stops one run, or every run of the session.
    pub fn abort(&self, session_key: &str, run_id: Option<&str>) {
        lock(&self.state).runs.0.retain(|id, (key, signal)| {
            let hit = match run_id.filter(|r| !r.is_empty()) {
                Some(run_id) => id == run_id,
                None => key == session_key,
            };
            if hit {
                signal.send_replace(true);
            }
            !hit
        });
    }

    fn require_started(&self) -> Result<ApiConfig, Error> {
        let state = lock(&self.state);
        if state.started {
            Ok(state.config.clone())
        } else {
            Err(Error("ClaudeProvider not started. Call start() first.".into()))
        }
    }

    fn max_tokens(&self, config: &ApiConfig) -> f64 {
        self.deps.settings.claude_max_tokens().or(config.max_tokens).unwrap_or(DEFAULT_MAX_TOKENS)
    }

    fn params(&self, model: &str, max_tokens: f64, messages: &[ChatMessage], system: Option<String>) -> Map<String, Value> {
        let mut params = Map::new();
        params.insert("model".into(), model.into());
        params.insert("max_tokens".into(), number_value(max_tokens));
        params.insert("messages".into(), json!(self.deps.shaping.normalize_alternating(messages)));
        if let Some(system) = system.filter(|s| !s.is_empty()) {
            params.insert("system".into(), system.into());
        }
        params
    }

    /// Adaptive for every model not provably old; a fixed budget below
    /// `max_tokens` for the legacy ones that think.
    fn apply_thinking(&self, params: &mut Map<String, Value>, model: &str, max_tokens: f64) {
        if !self.deps.shaping.is_legacy_thinking(model) {
            params.insert("thinking".into(), json!({ "type": "adaptive", "display": "summarized" }));
            return;
        }
        if !["claude-3-7", "claude-sonnet-4", "claude-opus-4", "claude-haiku-4"].iter().any(|p| model.starts_with(p)) {
            return;
        }
        // `clamp` keeps a NaN ceiling NaN, as `Math.max` and `Math.min` do.
        let budget = (max_tokens * 0.5).floor().clamp(1024.0, LEGACY_THINKING_BUDGET);
        if budget >= max_tokens {
            return;
        }
        params.insert("thinking".into(), json!({ "type": "enabled", "budget_tokens": number_value(budget) }));
    }

    /// One `POST /v1/messages` as the SDK sends it: two retries, its errors.
    async fn post(&self, config: &ApiConfig, body: &Value, stream: bool, signal: &mut Abort) -> Result<HttpResponse, Failure> {
        let env = &self.deps.env;
        let api_key = config.api_key.clone().or_else(|| env.api_key.clone());
        let timeout_ms = 600_000;
        if !stream {
            let max = body["max_tokens"].as_f64().unwrap_or(0.0);
            let limited = body["model"].as_str().is_some_and(|m| NONSTREAMING_LIMITED.contains(&m));
            if 3_600_000.0 * max / 128_000.0 > 600_000.0 || (limited && max > 8192.0) {
                return Err(Failure::Message(
                    "Streaming is required for operations that may take longer than 10 minutes. See https://github.com/anthropics/anthropic-sdk-typescript#long-requests for more details".into(),
                ));
            }
        }
        if api_key.is_none() && env.auth_token.is_none() {
            return Err(Failure::Message(
                "Could not resolve authentication method. Expected either apiKey or authToken to be set. Or for one of the \"X-Api-Key\" or \"Authorization\" headers to be explicitly omitted".into(),
            ));
        }
        let base = env.base_url.clone().unwrap_or_else(|| "https://api.anthropic.com".into());
        let url = format!("{}/v1/messages", base.strip_suffix('/').unwrap_or(&base));
        let payload = stringify(body);
        let mut retries = 0;
        loop {
            let mut headers = vec![
                ("accept".to_owned(), "application/json".to_owned()),
                ("x-stainless-retry-count".to_owned(), retries.to_string()),
                ("x-stainless-timeout".to_owned(), (timeout_ms / 1000).to_string()),
                ("anthropic-version".to_owned(), "2023-06-01".to_owned()),
                ("content-type".to_owned(), "application/json".to_owned()),
            ];
            headers.extend(api_key.clone().map(|k| ("x-api-key".to_owned(), k)));
            headers.extend(env.auth_token.as_ref().map(|t| ("authorization".to_owned(), format!("Bearer {t}"))));
            headers.extend(stream.then(|| ("x-stainless-helper-method".to_owned(), "stream".to_owned())));
            let request = HttpRequest { method: "POST", url: url.clone(), headers, body: Some(payload.clone()), timeout_ms };
            let answer = tokio::select! {
                biased;
                () = aborted(signal) => return Err(Failure::Aborted),
                answer = tokio::time::timeout(Duration::from_millis(timeout_ms), self.deps.http.send(request)) => answer.unwrap_or(Err(HttpError::Timeout)),
            };
            let delay = match answer {
                Ok(response) if (200..300).contains(&response.status) => return Ok(response),
                Ok(response) => {
                    let retry = match header(&response, "x-should-retry") {
                        Some("true") => true,
                        Some("false") => false,
                        _ => matches!(response.status, 408 | 409 | 429) || response.status >= 500,
                    };
                    if !retry || retries == 2 {
                        let status = response.status;
                        let text = read_text(response.body).await.unwrap_or_else(|e| match e {
                            HttpError::Timeout => "Request timed out.".into(),
                            HttpError::Network(m) => m,
                        });
                        let parsed = serde_json::from_str::<Value>(&text).ok();
                        let fallback = (!parsed.as_ref().is_some_and(js::truthy)).then_some(text);
                        return Err(Failure::Message(api_message(Some(status), parsed.as_ref(), fallback)));
                    }
                    retry_delay(Some(&response), retries)
                }
                Err(error) if retries == 2 => {
                    let message = if error == HttpError::Timeout { "Request timed out." } else { "Connection error." };
                    return Err(Failure::Message(message.into()));
                }
                Err(_) => retry_delay(None, retries),
            };
            retries += 1;
            tokio::select! {
                biased;
                () = aborted(signal) => return Err(Failure::Aborted),
                () = tokio::time::sleep(delay) => {}
            }
        }
    }

    async fn open_stream(&self, config: &ApiConfig, body: &Value, signal: &mut Abort) -> Result<MessageStream, Failure> {
        Ok(MessageStream::new(self.post(config, body, true, signal).await?.body))
    }

    /// Streams one turn into `sink` and returns the run id. Single turn: a tool
    /// call is announced, its result never goes back to the model.
    pub async fn send_chat(&self, session_key: &str, message: &str, sink: &Sink, options: ApiSendOptions) -> Result<String, Error> {
        let config = self.require_started()?;
        let run_id = uuid::Uuid::new_v4().to_string();
        let (sender, mut signal) = watch::channel(false);
        lock(&self.state).runs.0.insert(run_id.clone(), (session_key.to_owned(), sender));

        let model = options.model.clone().unwrap_or_else(|| self.default_model());
        let max_tokens = self.max_tokens(&config);
        let (system, mut conversation) = split_system(&options.history);
        conversation.push(ChatMessage { role: "user".into(), content: message.to_owned() });
        let mut params = self.params(&model, max_tokens, &conversation, system);
        self.apply_thinking(&mut params, &model, max_tokens);
        if !options.tools.is_empty() {
            params.insert("tools".into(), Value::Array(options.tools));
        }
        // After the tools: they come first in the cached prefix.
        let mut body = Value::Object(params);
        self.deps.shaping.apply_prompt_cache(&mut body, false);
        body["stream"] = true.into();

        if let Err(failure) = self.run_turn(&config, &body, sink, &mut signal).await {
            match failure {
                Failure::Message(_) if *signal.borrow() => emit(sink, "onAborted", vec![]),
                Failure::Aborted => emit(sink, "onAborted", vec![]),
                Failure::Message(m) => emit(sink, "onError", vec![m.into()]),
            }
        }
        lock(&self.state).runs.0.remove(&run_id);
        Ok(run_id)
    }

    async fn run_turn(&self, config: &ApiConfig, body: &Value, sink: &Sink, signal: &mut Abort) -> Result<(), Failure> {
        let mut stream = self.open_stream(config, body, signal).await?;
        let mut full_text = String::new();
        // Open tool blocks by index: id, name, input JSON so far.
        let mut tools: HashMap<i64, (Value, Value, String)> = HashMap::new();
        loop {
            let event = tokio::select! {
                biased;
                () = aborted(signal) => return Err(Failure::Aborted),
                event = stream.next() => event?,
            };
            let Some(event) = event else { return Ok(()) };
            let index = event["index"].as_i64().unwrap_or(0);
            match event["type"].as_str() {
                Some("content_block_delta") => {
                    let delta = &event["delta"];
                    match delta["type"].as_str() {
                        Some("text_delta") => {
                            full_text.push_str(delta["text"].as_str().unwrap_or(""));
                            emit(sink, "onTextDelta", vec![delta["text"].clone(), full_text.as_str().into()]);
                        }
                        Some("thinking_delta") => emit(sink, "onThinkingDelta", vec![delta["thinking"].clone()]),
                        Some("input_json_delta") => {
                            if let Some((_, _, buffer)) = tools.get_mut(&index) {
                                buffer.push_str(delta["partial_json"].as_str().unwrap_or(""));
                            }
                        }
                        _ => {}
                    }
                }
                Some("content_block_start") if event["content_block"]["type"] == "tool_use" => {
                    let block = &event["content_block"];
                    tools.insert(index, (block["id"].clone(), block["name"].clone(), String::new()));
                }
                Some("content_block_stop") => {
                    if let Some((id, name, buffer)) = tools.remove(&index) {
                        let input = if buffer.is_empty() {
                            json!({})
                        } else {
                            serde_json::from_str(&buffer).unwrap_or_else(|_| json!({ "_raw": buffer }))
                        };
                        emit(sink, "onToolStart", vec![id, name, input]);
                    }
                }
                Some("message_stop") => emit(sink, "onDone", vec![]),
                _ => {}
            }
        }
    }

    /// The reply as OpenAI-compatible SSE lines. `abort` is the request's signal;
    /// dropping the receiver also stops the call.
    pub fn stream_http(self: &Arc<Self>, messages: &[ChatMessage], abort: Option<Abort>) -> Result<mpsc::Receiver<String>, Error> {
        let config = self.require_started()?;
        let model = self.default_model();
        let max_tokens = self.max_tokens(&config);
        let (system, conversation) = split_system(messages);
        let mut params = self.params(&model, max_tokens, &conversation, system);
        self.apply_thinking(&mut params, &model, max_tokens);
        let mut body = Value::Object(params);
        self.deps.shaping.apply_prompt_cache(&mut body, false);
        body["stream"] = true.into();

        let (lines, receiver) = mpsc::channel(64);
        let provider = self.clone();
        tokio::spawn(async move {
            let (_keep, never) = watch::channel(false);
            let mut signal = abort.unwrap_or(never);
            let turn = async {
                let mut stream = provider.open_stream(&config, &body, &mut signal).await?;
                loop {
                    let event = tokio::select! {
                        biased;
                        () = aborted(&mut signal) => return Err(Failure::Aborted),
                        event = stream.next() => event?,
                    };
                    let Some(event) = event else { return Ok(()) };
                    let line = match event["type"].as_str() {
                        Some("content_block_delta") if event["delta"]["type"] == "text_delta" => {
                            let chunk = json!({ "choices": [{ "index": 0, "delta": { "content": event["delta"]["text"] } }] });
                            format!("data: {}\n\n", stringify(&chunk))
                        }
                        Some("message_stop") => "data: [DONE]\n\n".into(),
                        _ => continue,
                    };
                    if lines.send(line).await.is_err() {
                        return Ok(());
                    }
                }
            };
            let failed: Option<Failure> = tokio::select! {
                () = lines.closed() => None,
                done = turn => done.err(),
            };
            if let Some(failure) = failed {
                let chunk = json!({ "error": { "message": failure.message() } });
                let _ = lines.send(format!("data: {}\n\n", stringify(&chunk))).await;
                let _ = lines.send("data: [DONE]\n\n".into()).await;
            }
        });
        Ok(receiver)
    }

    /// A one-shot completion: only tools and system are marked for the cache.
    pub async fn complete(&self, messages: &[ChatMessage], options: &CompletionOptions) -> Result<CompletionResult, Error> {
        let config = self.require_started()?;
        let model = self.completion_model(options);
        let max_tokens = self.max_tokens(&config);
        let (system, conversation) = split_system(messages);
        let mut body = Value::Object(self.params(&model, max_tokens, &conversation, system));
        self.deps.shaping.apply_prompt_cache(&mut body, true);

        let (_keep, mut signal) = watch::channel(false);
        let response = self.post(&config, &body, false, &mut signal).await.map_err(|f| Error(f.message()))?;
        let text = read_text(response.body).await.map_err(|e| {
            Error(match e {
                HttpError::Timeout => "Request timed out.".into(),
                HttpError::Network(m) => m,
            })
        })?;
        let answer: Value = serde_json::from_str(&text).map_err(|e| Error(e.to_string()))?;
        let blocks = answer["content"].as_array().ok_or_else(|| Error("the response has no content".into()))?;
        let content = blocks.iter().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).collect();
        // `input_tokens` is the fresh share only.
        let usage = &answer["usage"];
        let count = |v: &Value| v.as_f64().unwrap_or(0.0);
        let read = count(&usage["cache_read_input_tokens"]);
        let write = count(&usage["cache_creation_input_tokens"]);
        Ok(CompletionResult {
            content,
            usage: Some(CompletionUsage {
                prompt_tokens: count(&usage["input_tokens"]) + read + write,
                completion_tokens: count(&usage["output_tokens"]),
                cache_read_tokens: read,
                cache_creation_tokens: write,
                cache_creation1h_tokens: count(&usage["cache_creation"]["ephemeral_1h_input_tokens"]),
                model: Some(Some(answer["model"].clone()).filter(js::truthy).unwrap_or_else(|| model.into())),
                cost_usd: None,
            }),
            error: None,
        })
    }

    /// `GET /v1/models`, five seconds, no retry: status and ids-bearing body.
    async fn get_models(&self, api_key: &str) -> Result<(u16, Result<Value, String>), String> {
        let request = HttpRequest {
            method: "GET",
            url: "https://api.anthropic.com/v1/models".into(),
            headers: vec![("x-api-key".into(), api_key.into()), ("anthropic-version".into(), "2023-06-01".into())],
            body: None,
            timeout_ms: 5000,
        };
        let describe = |e| match e {
            HttpError::Timeout => "The operation timed out.".to_owned(),
            HttpError::Network(m) => m,
        };
        let call = async {
            let response = self.deps.http.send(request).await.map_err(describe)?;
            let status = response.status;
            if !(200..300).contains(&status) {
                return Ok((status, Ok(Value::Null)));
            }
            let text = read_text(response.body).await.map_err(describe)?;
            Ok((status, serde_json::from_str(&text).map_err(|e| e.to_string())))
        };
        tokio::time::timeout(Duration::from_secs(5), call).await.unwrap_or_else(|_| Err("The operation timed out.".into()))
    }

    pub async fn diagnose(&self) -> Diagnostic {
        let api_key = lock(&self.state).config.api_key.clone().filter(|k| !k.is_empty());
        let requirements = vec![Requirement {
            key: "ANTHROPIC_API_KEY",
            label: "Anthropic API key",
            present: api_key.is_some(),
            hint: api_key.is_none().then_some("Set ANTHROPIC_API_KEY in env, or configure in Settings."),
        }];
        let Some(api_key) = api_key else {
            return Diagnostic { name: NAME, status: "unavailable", models_count: None, requirements, last_error: None };
        };
        let (status, models_count, last_error) = match self.get_models(&api_key).await {
            Ok((200..=299, Ok(data))) => ("ready", data["data"].as_array().map_or(0, Vec::len), None),
            Ok((200..=299, Err(error))) => ("unavailable", 0, Some(error)),
            Ok((code @ (401 | 403), _)) => ("error", 0, Some(format!("Auth failed (HTTP {code})"))),
            Ok((code, _)) => ("unavailable", 0, Some(format!("HTTP {code}"))),
            Err(error) => ("unavailable", 0, Some(error)),
        };
        Diagnostic { name: NAME, status, models_count: Some(models_count), requirements, last_error }
    }

    /// The live list, undated aliases when there are some; the known list on any
    /// failure.
    pub async fn list_models(&self) -> Vec<String> {
        let known = || KNOWN_MODELS.map(str::to_owned).into();
        let Some(api_key) = lock(&self.state).config.api_key.clone().filter(|k| !k.is_empty()) else { return known() };
        let Ok((200..=299, Ok(data))) = self.get_models(&api_key).await else { return known() };
        let ids: Vec<String> = data["data"].as_array().into_iter().flatten().filter_map(|m| m["id"].as_str()).map(str::to_owned).collect();
        let alias = Regex::new(r"^claude-(opus|sonnet|haiku)-[0-9]+(?:-[0-9]+)?$").ok();
        let aliases: Vec<String> = ids.iter().filter(|id| alias.as_ref().is_some_and(|re| re.is_match(id))).cloned().collect();
        if aliases.is_empty() {
            ids.into_iter().filter(|id| id.starts_with("claude-")).collect()
        } else {
            aliases
        }
    }
}

fn emit(sink: &Sink, method: &'static str, args: Vec<Value>) {
    sink.emit(StreamEvent { method, args });
}
