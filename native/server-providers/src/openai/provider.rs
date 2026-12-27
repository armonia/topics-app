//! `openai.ts`: the Chat Completions API spoken directly with an API key.

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use futures_util::StreamExt;
use serde_json::{json, Value};

use super::ports::OpenAiSettings;
use super::wire::{self, BodyInput, SseReader, StreamFailure, WireErrorVoice, WireEvent, WireMessage};
use crate::api::*;
use crate::core::procs::RunRegistry;

const API_BASE: &str = "https://api.openai.com/v1";
const DEFAULT_MODEL: &str = "gpt-4o";
const DEFAULT_MAX_TOKENS: u64 = 8192;
const MODELS_TTL: Duration = Duration::from_secs(30);
const MODELS_ERROR_TTL: Duration = Duration::from_secs(5);
const MODELS_TIMEOUT: Duration = Duration::from_secs(5);
const FALLBACK_MODELS: [&str; 4] = ["gpt-4o", "gpt-4o-mini", "gpt-4-turbo", "o3-mini"];

#[derive(Debug, Clone, Default)]
pub struct OpenAiConfig {
    pub api_key: String,
    pub model: Option<String>,
    pub max_tokens: Option<f64>,
}

/// What a catalog probe found, cached for a while.
#[derive(Debug, Clone)]
pub(crate) struct Catalog {
    pub status: ProviderStatus,
    pub models: Vec<String>,
    /// Windows the endpoint itself reported.
    pub windows: std::collections::BTreeMap<String, f64>,
    pub last_error: Option<String>,
}

/// Diagnostics and the picker share one request; a reply that belongs to a
/// replaced configuration cannot fill the new one's cache.
#[derive(Default)]
pub(crate) struct CatalogCache {
    cached: Option<(Instant, Catalog)>,
    pending: Option<Arc<tokio::sync::OnceCell<Catalog>>>,
}

impl CatalogCache {
    pub fn clear(&mut self) {
        self.cached = None;
        self.pending = None;
    }

    pub fn last(&self) -> Option<&Catalog> {
        self.cached.as_ref().map(|(_, c)| c)
    }

    pub async fn probe<F: std::future::Future<Output = Catalog>>(cache: &Mutex<Self>, fetch: impl FnOnce() -> F) -> Catalog {
        let cell = {
            let mut state = lock(cache);
            if let Some((until, catalog)) = &state.cached {
                if Instant::now() < *until {
                    return catalog.clone();
                }
            }
            state.pending.get_or_insert_with(Arc::default).clone()
        };
        let catalog = cell.get_or_init(fetch).await.clone();
        let mut state = lock(cache);
        if state.pending.as_ref().is_some_and(|p| Arc::ptr_eq(p, &cell)) {
            let ttl = if catalog.status == ProviderStatus::Ready { MODELS_TTL } else { MODELS_ERROR_TTL };
            state.cached = Some((Instant::now() + ttl, catalog.clone()));
            state.pending = None;
        }
        catalog
    }
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

/// This transport serves text Chat Completions, not specialized Responses models.
fn is_chat_model(id: &str) -> bool {
    let family = id.starts_with("gpt-") || (id.starts_with('o') && id[1..].starts_with(|c: char| c.is_ascii_digit()));
    const OTHER: [&str; 10] = ["image", "audio", "realtime", "transcribe", "transcription", "tts", "codex", "deep-research", "pro", "instruct"];
    let framed = format!("-{id}-");
    family && !OTHER.iter().any(|word| framed.contains(&format!("-{word}-")))
}

fn sanitize_upstream_error(status: u16) -> String {
    match status {
        401 | 403 => "OpenAI auth failed. Check your API key in Settings.".into(),
        429 => "OpenAI rate limit reached. Try again shortly.".into(),
        500.. => format!("OpenAI service error (HTTP {status})"),
        _ => format!("OpenAI request failed (HTTP {status})"),
    }
}

fn error_voice() -> WireErrorVoice {
    WireErrorVoice {
        invalid_key: sanitize_upstream_error(401),
        rate_limited: sanitize_upstream_error(429),
        generic: "OpenAI stream failed. Try again shortly.".into(),
        incomplete: "OpenAI returned an incomplete stream event.".into(),
        truncated: "OpenAI stream ended before the response completed.".into(),
    }
}

/// Is there a body to read on a successful answer?
pub(crate) fn readable(response: &reqwest::Response) -> bool {
    response.status().is_success() && !matches!(response.status().as_u16(), 204 | 205)
}

pub(crate) fn wire_messages<'a>(history: &'a [ChatMessage], message: Option<&'a str>) -> Vec<WireMessage<'a>> {
    let role = |r: ChatRole| match r {
        ChatRole::System => "system",
        ChatRole::User => "user",
        ChatRole::Assistant => "assistant",
    };
    history
        .iter()
        .map(|m| WireMessage { role: role(m.role), content: &m.content })
        .chain(message.map(|content| WireMessage { role: "user", content }))
        .collect()
}

pub struct OpenAiProvider {
    config: Mutex<OpenAiConfig>,
    settings: Arc<dyn OpenAiSettings>,
    base_url: String,
    client: reqwest::Client,
    runs: RunRegistry,
    started: Mutex<bool>,
    catalog: Mutex<CatalogCache>,
}

impl OpenAiProvider {
    pub fn new(config: OpenAiConfig, settings: Arc<dyn OpenAiSettings>) -> Self {
        Self {
            config: Mutex::new(config),
            settings,
            base_url: API_BASE.into(),
            client: wire::http_client(),
            runs: RunRegistry::default(),
            started: Mutex::new(false),
            catalog: Mutex::default(),
        }
    }

    /// Where the API is: tests point it at a fake server.
    pub fn with_base_url(mut self, base_url: &str) -> Self {
        self.base_url = base_url.to_string();
        self
    }

    /// New requests adopt the new key; requests already sent keep running.
    pub fn update_config(&self, config: OpenAiConfig) {
        let mut current = lock(&self.config);
        if config.api_key != current.api_key {
            lock(&self.catalog).clear();
        }
        *current = config;
    }

    fn api_key(&self) -> String {
        lock(&self.config).api_key.clone()
    }

    fn model(&self) -> String {
        let configured = lock(&self.config).model.clone();
        self.settings.model().or(configured).unwrap_or_else(|| DEFAULT_MODEL.into())
    }

    fn max_tokens(&self) -> u64 {
        let configured = lock(&self.config).max_tokens;
        match self.settings.max_tokens().or(configured) {
            Some(n) if n.fract() == 0.0 && n > 0.0 => n as u64,
            _ => DEFAULT_MAX_TOKENS,
        }
    }

    fn post(&self, key: &str, body: String) -> reqwest::RequestBuilder {
        self.client
            .post(format!("{}/chat/completions", self.base_url))
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {key}"))
            .body(body)
    }

    async fn turn(&self, key: &str, body: String, handler: &Handler) -> Result<(), String> {
        let response = self.post(key, body).send().await.map_err(|e| wire::transport_message(&e))?;
        if !readable(&response) {
            let status = response.status().as_u16();
            let _ = response.bytes().await;
            return Err(sanitize_upstream_error(status));
        }
        let mut full_text = String::new();
        let mut emit = |event| match event {
            WireEvent::Delta(text) => {
                full_text.push_str(&text);
                handler.event(StreamEvent::TextDelta { text, full_text: full_text.clone() });
            }
            WireEvent::ToolStart { id, name, args } => handler.event(StreamEvent::ToolStart { tool_call_id: id, name, args: Some(args) }),
            WireEvent::Usage(_) => {}
        };
        let reader = SseReader::new(error_voice(), true, false);
        wire::consume_chat_completion_stream(response, reader, &mut emit).await.map_err(|failure| match failure {
            StreamFailure::Wire(message) => message,
            StreamFailure::Transport(error) => wire::transport_message(&error),
        })
    }

    async fn fetch_models(&self, key: String) -> Catalog {
        let failed = |status, error: String| Catalog { status, models: Vec::new(), windows: Default::default(), last_error: Some(error) };
        let unreadable = || failed(ProviderStatus::Unavailable, "OpenAI model catalog is unavailable. Try again shortly.".into());
        let request = self.client.get(format!("{}/models", self.base_url)).header("Authorization", format!("Bearer {key}")).timeout(MODELS_TIMEOUT);
        let Ok(response) = request.send().await else { return unreadable() };
        let status = response.status().as_u16();
        if !response.status().is_success() {
            let kind = if status == 401 || status == 403 { ProviderStatus::Error } else { ProviderStatus::Unavailable };
            return failed(kind, sanitize_upstream_error(status));
        }
        let Ok(bytes) = response.bytes().await else { return unreadable() };
        let data: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        let Some(items) = data.get("data").and_then(Value::as_array) else { return unreadable() };
        let mut models: Vec<String> = items.iter().filter_map(|i| i.get("id")?.as_str()).filter(|id| is_chat_model(id)).map(String::from).collect();
        models.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        models.dedup();
        Catalog { status: ProviderStatus::Ready, models, windows: Default::default(), last_error: None }
    }

    async fn probe_models(&self) -> Catalog {
        let key = self.api_key();
        CatalogCache::probe(&self.catalog, || self.fetch_models(key)).await
    }
}

fn sse_answer(status: u16, keep_alive: bool, text: String) -> HttpStream {
    let chunk: Result<Vec<u8>, ProviderError> = Ok(text.into_bytes());
    HttpStream { status, headers: sse_headers(keep_alive), body: futures_util::stream::iter([chunk]).boxed() }
}

fn sse_headers(keep_alive: bool) -> Vec<(&'static str, &'static str)> {
    let mut headers = vec![("Content-Type", "text/event-stream")];
    if keep_alive {
        headers.extend([("Cache-Control", "no-cache"), ("Connection", "keep-alive")]);
    }
    headers
}

fn error_event(message: &str) -> String {
    format!("data: {}\n\ndata: [DONE]\n\n", topics_server_core::js::stringify(&json!({ "error": { "message": message } })))
}

#[async_trait]
impl Provider for OpenAiProvider {
    fn name(&self) -> &str {
        "openai"
    }

    fn capabilities(&self) -> &[Capability] {
        &[Capability::Streaming, Capability::History]
    }

    fn context_strategy(&self) -> Option<ContextStrategy> {
        Some(ContextStrategy::HistoryAware)
    }

    fn connected(&self) -> bool {
        *lock(&self.started) && !self.api_key().is_empty()
    }

    fn start(&self) {
        *lock(&self.started) = true;
    }

    async fn stop(&self) {
        self.runs.abort_all();
        *lock(&self.started) = false;
    }

    /// Returns when the stream has ended, as in Bun.
    async fn send_chat(&self, session_key: &str, message: &str, handler: Handler, options: SendOptions) -> Result<SendOutcome, ProviderError> {
        let key = self.api_key();
        if key.is_empty() {
            handler.event(StreamEvent::Error { error: "OPENAI_API_KEY not configured".into() });
            return Ok(SendOutcome::default());
        }
        let (run_id, abort) = self.runs.start(session_key);
        let model = options.model.unwrap_or_else(|| self.model());
        let history = options.history.unwrap_or_default();
        let body = wire::build_chat_completion_body(BodyInput {
            model: &model,
            messages: wire_messages(&history, Some(message)),
            max_tokens: self.max_tokens(),
            stream: true,
            tools: wire::to_openai_functions(options.tools.as_deref().unwrap_or_default()),
            ..Default::default()
        });
        tokio::select! {
            biased;
            () = abort.cancelled() => handler.event(StreamEvent::Aborted { message: None }),
            result = self.turn(&key, body, &handler) => match result {
                Ok(()) => handler.event(StreamEvent::Done { message: None }),
                Err(error) => handler.event(StreamEvent::Error { error }),
            },
        }
        self.runs.finish(&run_id);
        Ok(SendOutcome { run_id: Some(run_id), not_sent: None })
    }

    async fn stream_http(&self, messages: Vec<ChatMessage>) -> Option<Result<HttpStream, ProviderError>> {
        let key = self.api_key();
        if key.is_empty() {
            return Some(Ok(sse_answer(200, false, error_event("OPENAI_API_KEY not configured"))));
        }
        let model = self.model();
        let body = wire::build_chat_completion_body(BodyInput {
            model: &model,
            messages: wire_messages(&messages, None),
            max_tokens: self.max_tokens(),
            stream: true,
            ..Default::default()
        });
        Some(match self.post(&key, body).send().await {
            Err(error) => Err(ProviderError(wire::transport_message(&error))),
            Ok(response) if !readable(&response) => {
                let status = response.status().as_u16();
                let _ = response.bytes().await;
                Ok(sse_answer(200, true, error_event(&sanitize_upstream_error(status))))
            }
            Ok(response) => Ok(HttpStream {
                status: response.status().as_u16(),
                headers: sse_headers(true),
                body: response.bytes_stream().map(|c| c.map(|b| b.to_vec()).map_err(|e| ProviderError(wire::transport_message(&e)))).boxed(),
            }),
        })
    }

    async fn complete(&self, messages: Vec<ChatMessage>, options: CompletionOptions) -> Result<CompletionResult, ProviderError> {
        let answer = |content: String| CompletionResult { content, usage: None, error: None };
        let key = self.api_key();
        if key.is_empty() {
            return Ok(answer("OPENAI_API_KEY not configured".into()));
        }
        let model = options.model.unwrap_or_else(|| self.model());
        let body = wire::build_chat_completion_body(BodyInput {
            model: &model,
            messages: wire_messages(&messages, None),
            max_tokens: self.max_tokens(),
            ..Default::default()
        });
        let failed = |e: reqwest::Error| ProviderError(wire::transport_message(&e));
        let response = self.post(&key, body).send().await.map_err(failed)?;
        if !response.status().is_success() {
            let status = response.status().as_u16();
            let _ = response.bytes().await;
            return Ok(answer(sanitize_upstream_error(status)));
        }
        let bytes = response.bytes().await.map_err(failed)?;
        let data: Value = serde_json::from_slice(&bytes).map_err(|_| ProviderError("Failed to parse JSON".into()))?;
        Ok(completion_of(&data))
    }

    async fn abort(&self, session_key: &str, run_id: Option<&str>, _reason: AbortReason) -> Result<(), ProviderError> {
        self.runs.abort(session_key, run_id);
        Ok(())
    }

    async fn diagnose(&self) -> Option<Diagnostic> {
        let has_key = !self.api_key().is_empty();
        let requirement = Requirement {
            key: "OPENAI_API_KEY".into(),
            label: "OpenAI API key".into(),
            present: has_key,
            hint: (!has_key).then(|| "Set OPENAI_API_KEY in your environment, or configure in Settings.".into()),
        };
        let mut diagnostic = Diagnostic {
            name: self.name().into(),
            status: ProviderStatus::Unavailable,
            is_default: None,
            binary_path: None,
            version: None,
            models_count: None,
            requirements: vec![requirement],
            last_error: None,
        };
        if has_key {
            let catalog = self.probe_models().await;
            diagnostic.status = catalog.status;
            diagnostic.models_count = Some(catalog.models.len() as u32);
            diagnostic.last_error = catalog.last_error;
        }
        Some(diagnostic)
    }

    async fn list_models(&self) -> Option<Result<Vec<String>, ProviderError>> {
        let fallback = || FALLBACK_MODELS.iter().map(|m| m.to_string()).collect();
        if self.api_key().is_empty() {
            return Some(Ok(fallback()));
        }
        let catalog = self.probe_models().await;
        Some(Ok(if catalog.status == ProviderStatus::Ready { catalog.models } else { fallback() }))
    }

    fn default_model(&self) -> Option<String> {
        Some(self.model())
    }
}

/// The `CompletionResult` of a non-streaming payload.
pub(crate) fn completion_of(data: &Value) -> CompletionResult {
    let (content, usage) = wire::read_completion_payload(data);
    let usage = usage.map(|u| CompletionUsage { prompt_tokens: u.prompt_tokens, completion_tokens: u.completion_tokens, ..Default::default() });
    CompletionResult { content, usage, error: None }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_text_chat_models_are_listed() {
        for id in ["gpt-4o", "o3", "gpt-4o-mini", "o3-mini"] {
            assert!(is_chat_model(id), "{id}");
        }
        for id in ["gpt-image-1", "gpt-4o-audio-preview", "gpt-5-pro", "o3-deep-research", "o3-pro-2025-06-10", "omni", "text-embedding-3", "gpt-3.5-turbo-instruct"] {
            assert!(!is_chat_model(id), "{id}");
        }
    }
}
