//! `openai-compatible.ts`: a configured endpoint. Chat only, one completion
//! round with no file or shell tools.

use std::collections::{BTreeMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::Value;

use super::compatible_config::{provider_name, DirectEndpointConfig, DirectEndpointProviderConfig, EndpointAuth};
use super::ports::{EndpointFetch, EndpointFetchError, EndpointRequest};
use super::provider::{completion_of, lock, readable, wire_messages, Catalog, CatalogCache};
use super::wire::{self, BodyInput, SseReader, StreamFailure, WireErrorVoice, WireEvent, WireUsage};
use crate::api::*;
use crate::core::procs::RunRegistry;
use crate::core::stop_reason::pattern;

const DEFAULT_TIMEOUT_MS: u64 = 180_000;
const MODELS_TIMEOUT: Duration = Duration::from_secs(8);
const DEFAULT_MAX_TOKENS: u64 = 4096;

fn describe_status(label: &str, status: u16) -> String {
    match status {
        401 | 403 => format!("{label} rejected the credentials. Check the token in Settings."),
        404 => format!("{label} has no chat completions at this address. Check the base URL in Settings."),
        429 => format!("{label} is rate limiting. Try again shortly."),
        500.. => format!("{label} returned a server error (HTTP {status})."),
        _ => format!("{label} refused the request (HTTP {status})."),
    }
}

/// `n.toLocaleString("en-US")` of a whole number of tokens.
fn grouped(n: f64) -> String {
    let digits = topics_server_core::js::number(n.abs().trunc());
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// A context overflow, said in a way that names the number.
pub fn describe_context_overflow(raw: &str, model: &str, window: Option<f64>) -> Option<String> {
    static ABOUT: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| pattern(r"(?i)context|prompt is too long|too many tokens|exceeds"));
    static OVER: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| pattern(r"(?i)exceed|too long|too large|too many|maximum"));
    if !ABOUT.is_match(raw) || !OVER.is_match(raw) {
        return None;
    }
    Some(match window.filter(|w| *w != 0.0) {
        Some(window) => format!("This conversation no longer fits the {} token window of {model}. Start a new chat or shorten the context.", grouped(window)),
        None => format!("This conversation no longer fits the context window of {model}. Start a new chat or shorten the context."),
    })
}

struct Settings {
    endpoint: DirectEndpointConfig,
    token: Option<String>,
}

pub struct OpenAiCompatibleProvider {
    name: String,
    settings: Mutex<Settings>,
    fetcher: Arc<dyn EndpointFetch>,
    started: Mutex<bool>,
    runs: RunRegistry,
    catalog: Mutex<CatalogCache>,
}

/// The usage a stream reported: one cumulative total, or increments to add up.
#[derive(Default)]
struct Usage {
    last: Option<WireUsage>,
    summed: (f64, f64),
    prompts: HashSet<u64>,
    cumulative: bool,
    reported: bool,
}

impl Usage {
    fn add(&mut self, usage: WireUsage) {
        self.last = Some(usage);
        if usage.prompt_tokens > 0.0 && !self.prompts.insert(usage.prompt_tokens.to_bits()) {
            self.cumulative = true;
        }
        self.summed.0 += usage.prompt_tokens;
        self.summed.1 += usage.completion_tokens;
    }

    fn total(&self) -> Option<WireUsage> {
        let last = self.last?;
        Some(if self.cumulative { last } else { WireUsage { prompt_tokens: self.summed.0, completion_tokens: self.summed.1 } })
    }

    fn report(&mut self, handler: &Handler, model: &str) {
        let Some(total) = self.total().filter(|_| !self.reported) else { return };
        self.reported = true;
        handler.event(StreamEvent::CallUsage {
            usage: CallUsage { input_tokens: total.prompt_tokens, output_tokens: total.completion_tokens, model: Some(model.into()), ..Default::default() },
        });
    }
}

fn fetch_message(error: EndpointFetchError) -> String {
    match error {
        EndpointFetchError::Refused(message) => message,
        EndpointFetchError::Failed(error) => wire::transport_message(&error),
    }
}

impl OpenAiCompatibleProvider {
    pub fn new(config: DirectEndpointProviderConfig, fetcher: Arc<dyn EndpointFetch>) -> Self {
        Self {
            name: provider_name(&config.endpoint),
            settings: Mutex::new(Settings { endpoint: config.endpoint, token: config.token }),
            fetcher,
            started: Mutex::new(false),
            runs: RunRegistry::default(),
            catalog: Mutex::default(),
        }
    }

    /// The label the user typed, for anything that talks to a person.
    pub fn label(&self) -> String {
        lock(&self.settings).endpoint.label.clone()
    }

    pub fn update_config(&self, config: DirectEndpointProviderConfig) {
        let mut current = lock(&self.settings);
        let changed = config.endpoint.base_url != current.endpoint.base_url || config.token != current.token;
        *current = Settings { endpoint: config.endpoint, token: config.token };
        if changed {
            lock(&self.catalog).clear();
        }
    }

    /// The window this endpoint declares for a model, config first.
    pub fn context_window_for(&self, model: &str) -> Option<f64> {
        let configured = lock(&self.settings).endpoint.context_windows.as_ref().and_then(|w| w.get(model).copied());
        configured.or_else(|| lock(&self.catalog).last().and_then(|c| c.windows.get(model).copied()))
    }

    fn model(&self) -> String {
        let configured = lock(&self.settings).endpoint.model_filter.as_ref().and_then(|f| f.first().cloned());
        configured.or_else(|| lock(&self.catalog).last().and_then(|c| c.models.first().cloned())).unwrap_or_default()
    }

    fn timeout(&self) -> Duration {
        Duration::from_millis(lock(&self.settings).endpoint.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS))
    }

    fn request(&self, method: &'static str, path: &str, body: Option<String>) -> EndpointRequest {
        let settings = lock(&self.settings);
        let mut headers = vec![("Content-Type", "application/json".to_string())];
        if let (EndpointAuth::Bearer, Some(token)) = (settings.endpoint.auth, settings.token.as_deref().filter(|t| !t.is_empty())) {
            headers.push(("Authorization", format!("Bearer {token}")));
        }
        EndpointRequest { method, url: format!("{}{path}", settings.endpoint.base_url), headers, body }
    }

    fn voice(&self) -> WireErrorVoice {
        let label = self.label();
        WireErrorVoice {
            invalid_key: describe_status(&label, 401),
            rate_limited: describe_status(&label, 429),
            generic: format!("{label} interrupted the stream. Try again shortly."),
            incomplete: format!("{label} returned an event this transport could not read."),
            truncated: format!("{label} ended the stream before the answer was complete."),
        }
    }

    /// The sentence for an answer that is not a success.
    async fn refusal(&self, response: reqwest::Response, model: &str) -> String {
        let status = response.status().as_u16();
        let detail = response.text().await.unwrap_or_default();
        describe_context_overflow(&detail, model, self.context_window_for(model)).unwrap_or_else(|| describe_status(&self.label(), status))
    }

    async fn turn(&self, request: EndpointRequest, model: &str, handler: &Handler, usage: &mut Usage) -> Result<(), String> {
        let response = self.fetcher.fetch(request).await.map_err(fetch_message)?;
        if !readable(&response) {
            return Err(self.refusal(response, model).await);
        }
        let mut full_text = String::new();
        let mut emit = |event| match event {
            WireEvent::Delta(text) => {
                full_text.push_str(&text);
                handler.event(StreamEvent::TextDelta { text, full_text: full_text.clone() });
            }
            WireEvent::ToolStart { id, name, args } => handler.event(StreamEvent::ToolStart { tool_call_id: id, name, args: Some(args) }),
            WireEvent::Usage(reported) => {
                usage.add(reported);
                handler.event(StreamEvent::ContextSize {
                    tokens: reported.prompt_tokens,
                    model: Some(model.into()),
                    window_tokens: self.context_window_for(model),
                });
            }
        };
        let reader = SseReader::new(self.voice(), true, true);
        wire::consume_chat_completion_stream(response, reader, &mut emit).await.map_err(|failure| match failure {
            StreamFailure::Wire(message) => message,
            StreamFailure::Transport(error) => wire::transport_message(&error),
        })
    }

    async fn completion(&self, request: EndpointRequest, model: &str) -> Result<CompletionResult, String> {
        let response = self.fetcher.fetch(request).await.map_err(fetch_message)?;
        if !response.status().is_success() {
            return Err(self.refusal(response, model).await);
        }
        let bytes = response.bytes().await.map_err(|e| wire::transport_message(&e))?;
        let data: Value = serde_json::from_slice(&bytes).map_err(|_| "Failed to parse JSON".to_string())?;
        Ok(completion_of(&data))
    }

    async fn fetch_models(&self) -> Catalog {
        let (allowed, label) = {
            let settings = lock(&self.settings);
            (settings.endpoint.model_filter.clone(), settings.endpoint.label.clone())
        };
        let failed = |status, last_error: String| Catalog {
            status,
            models: allowed.clone().unwrap_or_default(),
            windows: BTreeMap::new(),
            last_error: Some(last_error),
        };
        let silent = || failed(ProviderStatus::Unavailable, format!("{label} is not answering. Check that it is running and reachable."));
        let exchange = async {
            let response = self.fetcher.fetch(self.request("GET", "/models", None)).await.map_err(|error| match error {
                EndpointFetchError::Refused(message) => failed(ProviderStatus::Unavailable, message),
                EndpointFetchError::Failed(_) => silent(),
            })?;
            let status = response.status().as_u16();
            if !response.status().is_success() {
                let kind = if status == 401 || status == 403 { ProviderStatus::Error } else { ProviderStatus::Unavailable };
                return Err(failed(kind, describe_status(&label, status)));
            }
            let bytes = response.bytes().await.map_err(|_| silent())?;
            let data: Value = serde_json::from_slice(&bytes).map_err(|_| silent())?;
            let items = data.get("data").and_then(Value::as_array).ok_or_else(silent)?;
            let mut models: Vec<String> = Vec::new();
            let mut windows = BTreeMap::new();
            for item in items {
                let Some(id) = item.get("id").and_then(Value::as_str) else { continue };
                if allowed.as_ref().is_some_and(|a| !a.iter().any(|m| m == id)) {
                    continue;
                }
                if !models.iter().any(|m| m == id) {
                    models.push(id.to_string());
                }
                // llama-server reports the window it was started with.
                let window = item.get("meta").and_then(|m| m.get("n_ctx")).and_then(Value::as_f64);
                if let Some(window) = window.filter(|w| w.fract() == 0.0 && *w > 0.0) {
                    windows.insert(id.to_string(), window);
                }
            }
            Ok(Catalog { status: ProviderStatus::Ready, models, windows, last_error: None })
        };
        match tokio::time::timeout(MODELS_TIMEOUT, exchange).await {
            Ok(Ok(catalog) | Err(catalog)) => catalog,
            Err(_) => silent(),
        }
    }

    async fn probe_models(&self) -> Catalog {
        CatalogCache::probe(&self.catalog, || self.fetch_models()).await
    }
}

#[async_trait]
impl Provider for OpenAiCompatibleProvider {
    fn name(&self) -> &str {
        &self.name
    }

    fn capabilities(&self) -> &[Capability] {
        &[Capability::Streaming, Capability::History]
    }

    fn context_strategy(&self) -> Option<ContextStrategy> {
        Some(ContextStrategy::HistoryAware)
    }

    fn connected(&self) -> bool {
        let settings = lock(&self.settings);
        *lock(&self.started) && (settings.endpoint.auth != EndpointAuth::Bearer || settings.token.as_deref().is_some_and(|t| !t.is_empty()))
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
        let (run_id, abort) = self.runs.start(session_key);
        let model = options.model.unwrap_or_else(|| self.model());
        let history = options.history.unwrap_or_default();
        // A local model with a large window is the reason this exists.
        let max_tokens = self.context_window_for(&model).map_or(DEFAULT_MAX_TOKENS, |w| w.max(0.0) as u64).min(32_768);
        let include_usage = lock(&self.settings).endpoint.include_usage != Some(false);
        let body = wire::build_chat_completion_body(BodyInput {
            model: &model,
            messages: wire_messages(&history, Some(message)),
            max_tokens,
            stream: true,
            include_usage,
            tools: wire::to_openai_functions(options.tools.as_deref().unwrap_or_default()),
            ..Default::default()
        });
        let request = self.request("POST", "/chat/completions", Some(body));
        let mut usage = Usage::default();
        let result = tokio::select! {
            biased;
            () = abort.cancelled() => None,
            () = tokio::time::sleep(self.timeout()) => None,
            result = self.turn(request, &model, &handler, &mut usage) => Some(result),
        };
        match result {
            // An answer that was refused never streamed any usage.
            Some(Ok(())) => {
                usage.report(&handler, &model);
                let message = usage.total().map(|u| DoneMessage {
                    usage: Some(ProviderUsage { input_tokens: Some(u.prompt_tokens), output_tokens: Some(u.completion_tokens), ..Default::default() }),
                    ..Default::default()
                });
                handler.event(StreamEvent::Done { message });
            }
            Some(Err(error)) => {
                usage.report(&handler, &model);
                handler.event(StreamEvent::Error { error });
            }
            None => {
                usage.report(&handler, &model);
                handler.event(StreamEvent::Aborted { message: None });
            }
        }
        self.runs.finish(&run_id);
        Ok(SendOutcome { run_id: Some(run_id), not_sent: None })
    }

    async fn complete(&self, messages: Vec<ChatMessage>, options: CompletionOptions) -> Result<CompletionResult, ProviderError> {
        let model = options.model.unwrap_or_else(|| self.model());
        let body = wire::build_chat_completion_body(BodyInput {
            model: &model,
            messages: wire_messages(&messages, None),
            max_tokens: DEFAULT_MAX_TOKENS,
            ..Default::default()
        });
        let request = self.request("POST", "/chat/completions", Some(body));
        let answered = tokio::time::timeout(self.timeout(), self.completion(request, &model)).await;
        let content = match answered {
            Ok(Ok(result)) => return Ok(result),
            Ok(Err(message)) => message,
            Err(_) => "The operation timed out.".into(),
        };
        Ok(CompletionResult { content, usage: None, error: None })
    }

    async fn abort(&self, session_key: &str, run_id: Option<&str>, _reason: AbortReason) -> Result<(), ProviderError> {
        self.runs.abort(session_key, run_id);
        Ok(())
    }

    async fn diagnose(&self) -> Option<Diagnostic> {
        let (needs_token, id, label) = {
            let s = lock(&self.settings);
            let missing = s.endpoint.auth == EndpointAuth::Bearer && s.token.as_deref().is_none_or(str::is_empty);
            (missing, s.endpoint.id.clone(), s.endpoint.label.clone())
        };
        let mut diagnostic = Diagnostic {
            name: self.name.clone(),
            status: ProviderStatus::Unavailable,
            is_default: None,
            binary_path: None,
            version: None,
            models_count: None,
            requirements: vec![Requirement {
                key: format!("endpoint:{id}"),
                label: format!("{label} token"),
                present: !needs_token,
                hint: needs_token.then(|| "Add the token for this endpoint in Settings.".into()),
            }],
            last_error: None,
        };
        if !needs_token {
            let catalog = self.probe_models().await;
            diagnostic.status = catalog.status;
            diagnostic.models_count = Some(catalog.models.len() as u32);
            diagnostic.last_error = catalog.last_error;
        }
        Some(diagnostic)
    }

    async fn list_models(&self) -> Option<Result<Vec<String>, ProviderError>> {
        Some(Ok(self.probe_models().await.models))
    }

    fn default_model(&self) -> Option<String> {
        Some(self.model())
    }

    // An engine that declares windows says so even when it has none, as Bun does.
    fn declared_context_windows(&self) -> Option<serde_json::Value> {
        Some(crate::api::windows_value(self.model_context_windows()))
    }

    fn model_context_windows(&self) -> BTreeMap<String, f64> {
        let mut windows = lock(&self.catalog).last().map(|c| c.windows.clone()).unwrap_or_default();
        windows.extend(lock(&self.settings).endpoint.context_windows.clone().unwrap_or_default());
        windows
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_overflow_names_the_window() {
        let said = describe_context_overflow("the request exceeds the available context size", "m", Some(200_000.0)).unwrap();
        assert!(said.contains("200,000 token window of m"));
        assert_eq!(describe_context_overflow("bad request", "m", None), None);
    }
}
