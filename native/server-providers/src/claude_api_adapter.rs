//! [`ClaudeApiProvider`] seen as the server's [`Provider`].

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::Value;
use topics_server_claude_code::api::{Sink, StreamEvent, StreamSink};
use topics_server_claude_code::provider::claude_api::{ApiConfig, ApiSendOptions, ChatMessage, ClaudeApiProvider, CompletionOptions};

use crate::api as server;


/// The keys of `ClaudeProviderConfig` out of the configuration object.
pub fn api_config(config: &serde_json::Map<String, Value>) -> ApiConfig {
    let text = |key: &str| config.get(key).and_then(Value::as_str).map(str::to_owned);
    ApiConfig { api_key: text("apiKey"), model: text("model"), max_tokens: config.get("maxTokens").and_then(Value::as_f64) }
}

pub struct ClaudeApiAdapter(pub Arc<ClaudeApiProvider>);

/// The callbacks of `claude.ts`, handed to the server's handler.
struct Forward(server::Handler);

impl StreamSink for Forward {
    fn emit(&self, event: StreamEvent) {
        let text = |i: usize| event.args.get(i).and_then(Value::as_str).unwrap_or_default().to_owned();
        let mapped = match event.method {
            "onTextDelta" => server::StreamEvent::TextDelta { text: text(0), full_text: text(1) },
            "onThinkingDelta" => server::StreamEvent::ThinkingDelta { text: text(0) },
            "onToolStart" => server::StreamEvent::ToolStart { tool_call_id: text(0), name: text(1), args: event.args.get(2).and_then(Value::as_object).cloned() },
            "onDone" => server::StreamEvent::Done { message: None },
            "onError" => server::StreamEvent::Error { error: text(0) },
            "onAborted" => server::StreamEvent::Aborted { message: None },
            other => {
                eprintln!("[claude] unknown stream event {other}");
                return;
            }
        };
        self.0.event(mapped);
    }
}

pub(crate) fn messages(list: Vec<server::ChatMessage>) -> Vec<ChatMessage> {
    let role = |r: server::ChatRole| match r {
        server::ChatRole::System => "system",
        server::ChatRole::User => "user",
        server::ChatRole::Assistant => "assistant",
    };
    list.into_iter().map(|m| ChatMessage { role: role(m.role).into(), content: m.content }).collect()
}

pub(crate) fn completion_options(options: &server::CompletionOptions) -> CompletionOptions {
    CompletionOptions {
        model: options.model.clone(),
        reasoning_effort: options.reasoning_effort.clone(),
        user_facing: options.user_facing.unwrap_or(false),
        timeout_ms: options.timeout_ms.map(|t| t as f64),
    }
}

#[async_trait]
impl server::Provider for ClaudeApiAdapter {
    fn name(&self) -> &str {
        "claude"
    }

    fn capabilities(&self) -> &[server::Capability] {
        &[server::Capability::Streaming, server::Capability::Thinking, server::Capability::History]
    }

    fn context_strategy(&self) -> Option<server::ContextStrategy> {
        Some(server::ContextStrategy::HistoryAware)
    }

    fn connected(&self) -> bool {
        self.0.connected()
    }

    fn start(&self) {
        self.0.start()
    }

    async fn stop(&self) {
        self.0.stop()
    }

    async fn send_chat(&self, session_key: &str, message: &str, handler: server::Handler, options: server::SendOptions) -> Result<server::SendOutcome, server::ProviderError> {
        let sink: Sink = Arc::new(Forward(handler));
        let options = ApiSendOptions { model: options.model, history: messages(options.history.unwrap_or_default()), tools: options.tools.unwrap_or_default() };
        let run_id = self.0.send_chat(session_key, message, &sink, options).await.map_err(|e| server::ProviderError(e.0))?;
        Ok(server::SendOutcome { run_id: Some(run_id), not_sent: None })
    }

    async fn complete(&self, list: Vec<server::ChatMessage>, options: server::CompletionOptions) -> Result<server::CompletionResult, server::ProviderError> {
        let answer = self.0.complete(&messages(list), &completion_options(&options)).await.map_err(|e| server::ProviderError(e.0))?;
        let usage = answer.usage.map(|u| server::CompletionUsage {
            prompt_tokens: u.prompt_tokens,
            completion_tokens: u.completion_tokens,
            cache_read_tokens: Some(u.cache_read_tokens),
            cache_creation_tokens: Some(u.cache_creation_tokens),
            cache_creation_1h_tokens: Some(u.cache_creation1h_tokens),
            model: u.model.as_ref().and_then(Value::as_str).map(str::to_owned),
            cost_usd: u.cost_usd,
        });
        Ok(server::CompletionResult { content: answer.content, usage, error: answer.error })
    }

    async fn stream_http(&self, list: Vec<server::ChatMessage>) -> Option<Result<server::HttpStream, server::ProviderError>> {
        let lines = match self.0.stream_http(&messages(list), None) {
            Ok(lines) => lines,
            Err(e) => return Some(Err(server::ProviderError(e.0))),
        };
        let body = futures_util::stream::unfold(lines, |mut lines| async move { lines.recv().await.map(|line| (Ok(line.into_bytes()), lines)) });
        let headers = vec![("Content-Type", "text/event-stream"), ("Cache-Control", "no-cache"), ("Connection", "keep-alive")];
        Some(Ok(server::HttpStream { status: 200, headers, body: Box::pin(body) }))
    }

    async fn abort(&self, session_key: &str, run_id: Option<&str>, _reason: server::AbortReason) -> Result<(), server::ProviderError> {
        self.0.abort(session_key, run_id);
        Ok(())
    }

    async fn diagnose(&self) -> Option<server::Diagnostic> {
        let d = self.0.diagnose().await;
        let status = match d.status {
            "ready" => server::ProviderStatus::Ready,
            "error" => server::ProviderStatus::Error,
            _ => server::ProviderStatus::Unavailable,
        };
        Some(server::Diagnostic {
            name: d.name.to_owned(),
            status,
            is_default: None,
            binary_path: None,
            version: None,
            models_count: d.models_count.map(|n| u32::try_from(n).unwrap_or(u32::MAX)),
            requirements: d
                .requirements
                .into_iter()
                .map(|r| server::Requirement { key: r.key.to_owned(), label: r.label.to_owned(), present: r.present, hint: r.hint.map(str::to_owned) })
                .collect(),
            last_error: d.last_error,
        })
    }

    async fn list_models(&self) -> Option<Result<Vec<String>, server::ProviderError>> {
        Some(Ok(self.0.list_models().await))
    }

    fn default_model(&self) -> Option<String> {
        Some(self.0.default_model())
    }

    fn completion_model(&self, options: &server::CompletionOptions) -> Option<String> {
        Some(self.0.completion_model(&completion_options(options)))
    }
}
