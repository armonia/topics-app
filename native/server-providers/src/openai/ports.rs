//! What the openai group needs from other parts of the server.

use async_trait::async_trait;
use serde_json::Value;

/// `services/app-settings.ts`: the settings (and their environment fallbacks)
/// of the built-in OpenAI provider.
pub trait OpenAiSettings: Send + Sync {
    /// `resolveOpenaiModel()`.
    fn model(&self) -> Option<String>;
    /// `resolveOpenaiMaxTokens()`; anything not a positive integer is ignored.
    fn max_tokens(&self) -> Option<f64>;
}

/// One request toward a configured endpoint.
#[derive(Debug, Clone)]
pub struct EndpointRequest {
    pub method: &'static str,
    pub url: String,
    pub headers: Vec<(&'static str, String)>,
    pub body: Option<String>,
}

#[derive(Debug)]
pub enum EndpointFetchError {
    /// `EndpointUrlError`: the destination or a redirect hop is refused.
    Refused(String),
    Failed(reqwest::Error),
}

/// `lib/private-endpoint-url.ts`, `fetchCheckedEndpoint`: every hop is checked,
/// redirects are followed by hand and credentials stop at their origin.
#[async_trait]
pub trait EndpointFetch: Send + Sync {
    async fn fetch(&self, request: EndpointRequest) -> Result<reqwest::Response, EndpointFetchError>;
}

/// `services/direct-endpoint-store.ts`.
pub trait EndpointStore: Send + Sync {
    fn list(&self) -> Vec<super::compatible_config::DirectEndpointConfig>;
    fn secret(&self, id: &str) -> Option<String>;
}

/// The part of the provider registry the endpoint sync writes to.
pub trait EndpointRegistry {
    fn provider_names(&self) -> Vec<String>;
    fn register_endpoint(&self, config: super::compatible_config::DirectEndpointProviderConfig);
    fn remove_provider(&self, name: &str);
}

/// What `compactToBudget` answered.
#[derive(Debug, Clone, Default)]
pub struct Compacted {
    pub messages: Vec<Value>,
    pub dropped_messages: u64,
}

/// `native/history-rehydrate.ts` and `native/compaction.ts`. A message is an
/// `AgentMessage`: `{"role", "content": string | Block[]}`.
pub trait HandoffSource: Send + Sync {
    /// `rehydrateHistory(sessionKey, messageRows, null)`.
    fn rehydrate(&self, session_key: &str, message_rows: u64) -> Vec<Value>;
    fn compact_to_budget(&self, session_key: &str, messages: &[Value], budget_tokens: f64) -> Compacted;
    fn estimate_tokens(&self, messages: &[Value]) -> f64;
    /// `DROPPED`, the text a pruned tool result is replaced with.
    fn dropped_marker(&self) -> String;
}

/// `cleanApproveTaskIds` of `lib/chat-card-approval.ts`.
pub trait ApproveTaskIds: Send + Sync {
    fn clean(&self, raw: &Value) -> Vec<String>;
}

/// A probe that threw: it claims nothing.
#[derive(Debug, Clone, Copy)]
pub struct ProbeFailed;

/// `attentionBackground`'s answer.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct AttentionBackground {
    pub tasks: serde_json::Map<String, Value>,
    pub count: f64,
    pub kinds: Vec<String>,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundWorkDetail {
    pub tasks: Vec<Value>,
    pub last_signal_at: f64,
}

/// The background probes a registered provider may answer (claude-code today).
/// The defaults are those of a provider without the method.
#[async_trait]
pub trait BackgroundProbe: Send + Sync {
    fn attention_background(&self, _session_key: &str) -> Result<Option<AttentionBackground>, ProbeFailed> {
        Ok(None)
    }
    fn has_background_work(&self, _session_key: &str) -> Result<bool, ProbeFailed> {
        Ok(false)
    }
    fn has_task_work(&self, _session_key: &str) -> Result<bool, ProbeFailed> {
        Ok(false)
    }
    fn background_state(&self, _session_key: &str) -> Result<Option<String>, ProbeFailed> {
        Ok(None)
    }
    fn background_work_detail(&self, _session_key: &str) -> Result<Option<BackgroundWorkDetail>, ProbeFailed> {
        Ok(None)
    }
    fn background_session_keys(&self) -> Result<Vec<String>, ProbeFailed> {
        Ok(Vec::new())
    }
    fn can_abort(&self) -> bool {
        false
    }
    async fn abort(&self, _session_key: &str, _reason: crate::api::AbortReason) -> Result<(), ProbeFailed> {
        Ok(())
    }
}

/// `commandBackgroundWork` of `routes/processes.ts`.
pub trait CommandWork: Send + Sync {
    fn sessions(&self) -> Result<Vec<String>, ProbeFailed>;
    fn tasks(&self, session_key: &str) -> Result<Vec<Value>, ProbeFailed>;
}
