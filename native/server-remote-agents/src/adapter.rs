//! [`crate::provider::Provider`] as the registry's `api::Provider`.

use std::collections::HashMap;
use std::sync::Arc;

use async_trait::async_trait;
use serde::de::DeserializeOwned;
use serde_json::Value;
use topics_server_core::Db;
use topics_server_providers::api::{
    self, AbortReason, Capability, ChatMessage, ChatRole, CompletionOptions, CompletionResult, ContextStrategy, Diagnostic, Handler, ProviderError,
    SendOutcome, StreamEvent,
};

use crate::acp::agents::AgentSpec;
use crate::acp::helpers::ChatMessage as AcpMessage;
use crate::acp::process::Env;
use crate::acp::{AcpProvider, Limits};
use crate::acp_host::DbHost;
use crate::cloud::commands::GithubGate;
use crate::cloud::provider::ClaudeCloudProvider;
use crate::cloud::BoxFuture;
use crate::commands::EngineCommands;
use crate::provider::{Event, EventSink, Provider, SendOptions};

/// What an ACP provider takes from the server.
#[derive(Clone)]
pub struct Deps {
    pub db: Db,
    /// `process.env` as the server started.
    pub env: Arc<HashMap<String, String>>,
    /// The slash commands the engines announced.
    pub commands: Arc<EngineCommands>,
}

/// The server's one door to GitHub, as the cloud's git asks for it.
pub struct Gate(pub Arc<dyn Fn() -> BoxFuture<Result<(), String>> + Send + Sync>);

#[async_trait]
impl GithubGate for Gate {
    async fn acquire(&self) -> Result<(), String> {
        (self.0)().await
    }
}

/// `createProvider` for the `acp` kind: the config object Bun passes around in,
/// a provider of the registry out. Not started.
pub fn build_acp(config: &Value, deps: Deps) -> Result<Arc<dyn api::Provider>, String> {
    Ok(Arc::new(Adapter::acp(acp_provider(config, deps, Limits::default())?)))
}

/// The ACP provider of an `AcpProviderConfig` object, on the server's database.
/// Must run inside the server's tokio runtime: its writes go there.
pub fn acp_provider(config: &Value, deps: Deps, limits: Limits) -> Result<AcpProvider, String> {
    let text = |key: &str| config[key].as_str().filter(|s| !s.is_empty()).map(str::to_string);
    let spec = AgentSpec {
        name: text("name").ok_or("acp: the config has no name")?,
        command: text("command").ok_or("acp: the config has no command")?,
        args: config["args"].as_array().into_iter().flatten().filter_map(|a| a.as_str().map(str::to_string)).collect(),
        env: config["env"].as_object().map(|env| env.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect()),
    };
    let env = Env::new(deps.env.iter().map(|(k, v)| (k.clone(), v.clone())));
    let host = DbHost::new(deps).map_err(|e| format!("acp: {e}"))?;
    Ok(AcpProvider::new(spec, text("defaultWorkspace"), env, limits, Arc::new(host)))
}

pub struct Adapter {
    inner: Arc<dyn Provider>,
    /// What only an ACP agent has; `None` for the cloud.
    acp: Option<Arc<AcpProvider>>,
    capabilities: Vec<Capability>,
}

impl Adapter {
    pub fn acp(provider: AcpProvider) -> Self {
        let provider = Arc::new(provider);
        Self::new(provider.clone(), Some(provider))
    }

    pub fn cloud(provider: ClaudeCloudProvider) -> Self {
        Self::new(Arc::new(provider), None)
    }

    fn new(inner: Arc<dyn Provider>, acp: Option<Arc<AcpProvider>>) -> Self {
        let capabilities = inner.capabilities().iter().filter_map(|c| parse(Value::from(*c))).collect();
        Self { inner, acp, capabilities }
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
        // The history is the agent's: system blocks go inline in the turn.
        self.acp.as_ref().map(|_| ContextStrategy::InlineSystem)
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
        let Some(acp) = &self.acp else {
            // A title or a summary is not worth a VM.
            return Err(ProviderError("claude-cloud non fa completamenti di servizio".into()));
        };
        let messages: Vec<AcpMessage> = messages
            .into_iter()
            .map(|m| {
                let role = match m.role {
                    ChatRole::System => "system",
                    ChatRole::User => "user",
                    ChatRole::Assistant => "assistant",
                };
                AcpMessage { role: role.to_string(), content: m.content }
            })
            .collect();
        let content = acp.complete(&messages, options.model.as_deref()).await.map_err(ProviderError)?;
        Ok(CompletionResult { content, ..Default::default() })
    }

    async fn abort(&self, session_key: &str, _run_id: Option<&str>, reason: AbortReason) -> Result<(), ProviderError> {
        let reason = serde_json::to_value(reason).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_else(|| "user".into());
        self.inner.abort(session_key, &reason).await;
        Ok(())
    }
    fn is_turn_process_alive(&self, session_key: &str) -> Option<bool> {
        let _ = session_key;
        self.acp.as_ref().map(|a| a.is_turn_process_alive())
    }
    async fn reset_session(&self, session_key: &str) -> Result<(), ProviderError> {
        if let Some(acp) = self.acp.clone() {
            // It writes the database and waits for it: off the async threads.
            let key = session_key.to_string();
            tokio::task::spawn_blocking(move || acp.reset_session(&key)).await.map_err(|e| ProviderError(e.to_string()))?;
        }
        Ok(())
    }
    async fn diagnose(&self) -> Option<Diagnostic> {
        parse(self.inner.diagnose().await)
    }
    async fn list_models(&self) -> Option<Result<Vec<String>, ProviderError>> {
        self.acp.as_ref().map(|a| Ok(a.list_models()))
    }
    fn default_model(&self) -> Option<String> {
        self.acp.as_ref().and_then(|a| a.default_model())
    }
    fn owns_session(&self, session_key: &str) -> Option<bool> {
        self.acp.as_ref().map(|a| a.owns_session(session_key))
    }
    async fn has_pending_send(&self, session_key: &str) -> bool {
        self.acp.as_ref().is_some_and(|a| a.has_pending_send(session_key))
    }
}
