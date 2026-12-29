//! The public surface of the crate: the types its parts share and the functions
//! other cards call. Function bodies live in the modules re-exported below.

use std::sync::{Arc, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio_util::sync::CancellationToken;

pub use crate::access::{anthropic_messages_url, get_access_token, newest_claude_id, recover_after_401};
pub use crate::engine::{compact_to_budget, estimate_tokens, run_agent_turn, DROPPED};
pub use crate::guard::{decide, ToolDecision, TurnScope};
pub use crate::mcp::{execute_mcp_tool, is_mcp_tool, mcp_tool_specs};
pub use crate::tools::{coding_tools, execute_tool, is_blank_for_api, load_skill};
pub use crate::session::provider::{CompleteOptions, KeepAlive, ProviderDeps, SendOptions};
pub use crate::session::{compact_session_now, CompactNow, NativeProvider, ProviderConfig};
pub use crate::wiring::{tool_deps, ToolPorts, Wiring, GuardPorts};

/// One content block of a message, with the field names the model API uses.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Block {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input: Option<Map<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_use_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
    /// The arguments arrived cut: `input` is a stand-in, not the model's call.
    #[serde(rename = "inputTruncated", skip_serializing_if = "Option::is_none")]
    pub input_truncated: Option<bool>,
    /// The body of a `redacted_thinking`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
    /// The tool a `tool_reference` loads.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChatRole {
    User,
    Assistant,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Content {
    Text(String),
    Blocks(Vec<Block>),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentMessage {
    pub role: ChatRole,
    pub content: Content,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    /// A JSON schema object, passed to the API as written.
    pub input_schema: Value,
    /// The API holds each argument back until its value is complete, unless the tool
    /// asks for it as it is written: set where the row shows a command growing (CHAT-TOOL-17).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub eager_input_streaming: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolImage {
    #[serde(rename = "mediaType")]
    pub media_type: String,
    /// Base64.
    pub data: String,
    /// Names the image when it cannot be sent and becomes a text note: its path or its tool.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub label: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ToolResult {
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub images: Option<Vec<ToolImage>>,
    #[serde(rename = "isError", default, skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    /// Tools this result loads (`tool_search`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub references: Option<Vec<String>>,
}

impl ToolResult {
    pub fn ok(content: impl Into<String>) -> Self {
        Self { content: content.into(), ..Self::default() }
    }

    pub fn error(content: impl Into<String>) -> Self {
        Self { content: content.into(), is_error: Some(true), ..Self::default() }
    }
}

/// The current tail of a command still running.
pub type OnOutput = Arc<dyn Fn(&str) + Send + Sync>;
pub type ImageViews = Arc<dyn Fn(&str) -> usize + Send + Sync>;

#[derive(Clone, Default)]
pub struct ToolContext {
    /// The root this agent may work in.
    pub workspace: String,
    pub bash_timeout_ms: Option<u64>,
    pub signal: Option<AbortSignal>,
    pub session_key: Option<String>,
    pub on_output: Option<OnOutput>,
    /// How many times this chat has already been shown the image with this content id.
    pub image_views: Option<ImageViews>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum AutonomyLevel {
    #[serde(rename = "ask")]
    Ask,
    #[default]
    #[serde(rename = "auto-apply")]
    AutoApply,
    #[serde(rename = "yolo")]
    Yolo,
}

/// Why a turn was stopped (`StopCause` of `stop-reason.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StopCause {
    User,
    Watchdog,
    WallClock,
    ServerShutdown,
    Stall,
    ToolBudget,
    SessionReset,
    ProcessDied,
    TurnInFlight,
    Superseded,
    ProviderError,
    RateLimit,
    Refusal,
    ApiUnavailable,
    BrokerDied,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnEnd {
    EndTurn,
    MaxTokens,
    MaxTurnRequests,
    Refusal,
    Cancelled,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TurnEndInfo {
    pub end: TurnEnd,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cause: Option<StopCause>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// The id of the user row the turn answers.
    #[serde(rename = "turnId", default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
}

/// `AbortSignal` with its reason: who aborts says why, and the first one wins.
#[derive(Debug, Clone, Default)]
pub struct AbortSignal {
    token: CancellationToken,
    cause: Arc<OnceLock<Option<StopCause>>>,
}

impl AbortSignal {
    pub fn abort(&self, cause: Option<StopCause>) {
        let _ = self.cause.set(cause);
        self.token.cancel();
    }

    pub fn aborted(&self) -> bool {
        self.token.is_cancelled()
    }

    pub fn cause(&self) -> Option<StopCause> {
        self.cause.get().copied().flatten()
    }

    pub async fn cancelled(&self) {
        self.token.cancelled().await
    }
}

/// Token counts of one call or of a turn (`ProviderUsage`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProviderUsage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_creation: Option<u64>,
    #[serde(rename = "cacheCreation1h", skip_serializing_if = "Option::is_none")]
    pub cache_creation_1h: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_read: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<u64>,
}

/// What a turn tells whoever is watching it (`StreamHandler`). One method
/// carries the events that only report; `event` is the callback's name in
/// camel case (`onTextDelta`), `args` its arguments as a JSON array.
pub trait StreamHandler: Send + Sync {
    fn event(&self, event: &str, args: Vec<Value>);
}
