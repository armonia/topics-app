//! [`crate::provider::Provider`] as the registry's `api::Provider`.

use std::sync::Arc;

use async_trait::async_trait;
use serde::de::DeserializeOwned;
use serde_json::Value;
use topics_server_providers::api::{
    self, AbortReason, Capability, ChatMessage, ChatRole, CompletionOptions, CompletionResult, ContextStrategy, Diagnostic, Handler, ProviderError,
    SendOutcome, StreamEvent,
};

use crate::acp::{AcpProvider, Config};
use crate::cloud::creds::Endpoints;
use crate::cloud::session::Timings;
use crate::cloud::ClaudeCloudProvider;
use crate::host::Deps;
use crate::provider::{Event, EventSink, Provider, SendOptions};

/// `createProvider` for the `acp` and `claude-cloud` kinds: the config object Bun
/// passes around in, a provider of the registry out. Not started.
pub fn build(config: &Value, deps: Deps, endpoints: Arc<Endpoints>) -> Result<Arc<dyn api::Provider>, String> {
    let text = |key: &str| config[key].as_str().map(str::to_string);
    let inner: Arc<dyn Provider> = match config["type"].as_str() {
        Some("acp") => Arc::new(AcpProvider::new(Config::from_json(config)?, deps)),
        Some("claude-cloud") => Arc::new(ClaudeCloudProvider::new(text("account"), text("model"), endpoints, deps, Timings::default())),
        other => return Err(format!("Unknown provider type: {}", other.unwrap_or("undefined"))),
    };
    Ok(Arc::new(Adapter::new(inner)))
}

pub struct Adapter {
    inner: Arc<dyn Provider>,
    capabilities: Vec<Capability>,
}

impl Adapter {
    pub fn new(inner: Arc<dyn Provider>) -> Self {
        let capabilities = inner.capabilities().iter().filter_map(|c| parse(Value::from(*c))).collect();
        Self { inner, capabilities }
    }
}

fn parse<T: DeserializeOwned>(value: Value) -> Option<T> {
    serde_json::from_value(value).ok()
}

/// One event of the crate as the callback the registry knows. `None`: a payload
/// the callback cannot carry.
pub fn stream_event(event: Event) -> Option<StreamEvent> {
    Some(match event {
        Event::TextDelta { text, full_text } => StreamEvent::TextDelta { text, full_text },
        Event::ThinkingStart => StreamEvent::ThinkingStart,
        Event::ThinkingDelta { text } => StreamEvent::ThinkingDelta { text },
        Event::ThinkingEnd => StreamEvent::ThinkingEnd,
        Event::ToolStart { tool_call_id, name, args } => StreamEvent::ToolStart { tool_call_id, name, args: args.and_then(parse) },
        Event::ToolUpdate { tool_call_id, partial_result } => StreamEvent::ToolUpdate { tool_call_id, partial_result },
        Event::ToolArgsUpdate { tool_call_id, args, update: _ } => StreamEvent::ToolArgsUpdate { tool_call_id, args: parse(args)?, partial: None },
        Event::ToolResult { tool_call_id, result, is_error } => StreamEvent::ToolResult { tool_call_id, result, is_error },
        Event::UserInputRequired { tool_call_id, tool_name, schema } => StreamEvent::UserInputRequired { tool_call_id, tool_name, schema: parse(schema)? },
        Event::CallUsage { usage } => StreamEvent::CallUsage { usage: parse(usage)? },
        Event::ContextSize { tokens, model, window_tokens } => {
            StreamEvent::ContextSize { tokens: tokens as f64, model, window_tokens: window_tokens.map(|w| w as f64) }
        }
        Event::Plan { steps } => StreamEvent::Plan { steps: parse(steps)? },
        Event::Done { message } => StreamEvent::Done { message: message.and_then(parse) },
        Event::Error { error } => StreamEvent::Error { error },
        Event::Aborted { message } => StreamEvent::Aborted { message: message.and_then(parse) },
    })
}

#[async_trait]
impl api::Provider for Adapter {
    fn name(&self) -> &str {
        self.inner.name()
    }
    fn capabilities(&self) -> &[Capability] {
        &self.capabilities
    }
    fn context_strategy(&self) -> Option<ContextStrategy> {
        self.inner.context_strategy().and_then(|s| parse(Value::from(s)))
    }
    fn connected(&self) -> bool {
        self.inner.connected()
    }
    fn start(&self) {
        self.inner.start()
    }
    async fn stop(&self) {
        self.inner.stop().await
    }

    async fn send_chat(&self, session_key: &str, message: &str, handler: Handler, options: api::SendOptions) -> Result<SendOutcome, ProviderError> {
        let sink: Arc<dyn EventSink> = Arc::new(move |event: Event| {
            if let Some(event) = stream_event(event) {
                handler.event(event);
            }
        });
        let receipt = self.inner.send_chat(session_key, message, sink, SendOptions { model: options.model }).await.map_err(ProviderError)?;
        Ok(SendOutcome { run_id: receipt.run_id, not_sent: receipt.not_sent })
    }

    async fn complete(&self, messages: Vec<ChatMessage>, options: CompletionOptions) -> Result<CompletionResult, ProviderError> {
        let messages = messages
            .into_iter()
            .map(|m| {
                let role = match m.role {
                    ChatRole::System => "system",
                    ChatRole::User => "user",
                    ChatRole::Assistant => "assistant",
                };
                (role.to_string(), m.content)
            })
            .collect();
        let content = self.inner.complete(messages, options.model).await.map_err(ProviderError)?;
        Ok(CompletionResult { content, ..Default::default() })
    }

    async fn abort(&self, session_key: &str, _run_id: Option<&str>, reason: AbortReason) -> Result<(), ProviderError> {
        let reason = serde_json::to_value(reason).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_else(|| "user".into());
        self.inner.abort(session_key, &reason).await;
        Ok(())
    }
    fn is_turn_process_alive(&self, session_key: &str) -> Option<bool> {
        self.inner.is_turn_process_alive(session_key)
    }
    async fn reset_session(&self, session_key: &str) -> Result<(), ProviderError> {
        self.inner.reset_session(session_key).await;
        Ok(())
    }
    async fn diagnose(&self) -> Option<Diagnostic> {
        parse(self.inner.diagnose().await)
    }
    async fn list_models(&self) -> Option<Result<Vec<String>, ProviderError>> {
        self.inner.list_models().map(Ok)
    }
    fn default_model(&self) -> Option<String> {
        self.inner.default_model()
    }
    fn owns_session(&self, session_key: &str) -> Option<bool> {
        self.inner.owns_session(session_key)
    }
    async fn has_pending_send(&self, session_key: &str) -> bool {
        self.inner.has_pending_send(session_key)
    }
}
