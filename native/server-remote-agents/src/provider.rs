//! The contract the external agents offer to the rest of the server: what they
//! implement of `AIProvider` in `server/providers/types.ts`. One turn in, a
//! stream of events out, a stop button.

use std::sync::Arc;

use async_trait::async_trait;
use serde::Serialize;
use serde_json::Value;

/// One call of the Bun `StreamHandler`, in the order it was made. The JSON form
/// is `{"type": "<handler method without "on">", ...arguments}`; absent
/// optional arguments are absent keys, as `JSON.stringify` writes them.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Event {
    TextDelta { text: String, full_text: String },
    ThinkingStart,
    ThinkingDelta { text: String },
    ThinkingEnd,
    ToolStart {
        tool_call_id: String,
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        args: Option<Value>,
    },
    ToolUpdate { tool_call_id: String, partial_result: String },
    ToolArgsUpdate {
        tool_call_id: String,
        args: Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        update: Option<Value>,
    },
    ToolResult {
        tool_call_id: String,
        result: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        is_error: Option<bool>,
    },
    UserInputRequired { tool_call_id: String, tool_name: String, schema: Value },
    CallUsage { usage: Value },
    ContextSize {
        tokens: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        window_tokens: Option<u64>,
    },
    Plan { steps: Value },
    Done {
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<Value>,
    },
    Error { error: String },
    Aborted {
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<Value>,
    },
}

/// Where a turn's events go. Called in order, from the provider's own task: it
/// must not block.
pub trait EventSink: Send + Sync {
    fn emit(&self, event: Event);
}

impl<F: Fn(Event) + Send + Sync> EventSink for F {
    fn emit(&self, event: Event) {
        self(event)
    }
}

#[derive(Clone, Debug, Default)]
pub struct SendOptions {
    pub model: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendReceipt {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub not_sent: Option<bool>,
}

#[async_trait]
pub trait Provider: Send + Sync {
    fn name(&self) -> &str;
    /// The strings of `ProviderCapability` in `server/providers/types.ts`.
    fn capabilities(&self) -> &[&'static str];
    fn connected(&self) -> bool;
    /// `contextStrategy`, when the provider declares one.
    fn context_strategy(&self) -> Option<&'static str> {
        None
    }
    fn start(&self);
    async fn stop(&self);
    /// Starts or runs a turn. Failures of the turn reach `sink` as `Error`
    /// events; `Err` is what the Bun method would have thrown.
    async fn send_chat(
        &self,
        session_key: &str,
        message: &str,
        sink: Arc<dyn EventSink>,
        options: SendOptions,
    ) -> Result<SendReceipt, String>;
    /// `reason` is one of `AbortReason` in `server/providers/types.ts`.
    async fn abort(&self, session_key: &str, reason: &str);
    /// The shape of `ProviderDiagnostic`.
    async fn diagnose(&self) -> Value;
    /// One-shot completion for service calls (titles, digests): `(role, content)` pairs in.
    async fn complete(&self, messages: Vec<(String, String)>, model: Option<String>) -> Result<String, String>;
    /// `/clear`: forget the agent's conversation for this chat.
    async fn reset_session(&self, _session_key: &str) {}
    /// `None`: the provider cannot tell.
    fn owns_session(&self, _session_key: &str) -> Option<bool> {
        None
    }
    fn has_pending_send(&self, _session_key: &str) -> bool {
        false
    }
    fn is_turn_process_alive(&self, _session_key: &str) -> Option<bool> {
        None
    }
    /// `None`: the provider has no model list.
    fn list_models(&self) -> Option<Vec<String>> {
        None
    }
    fn default_model(&self) -> Option<String> {
        None
    }
}
