//! `server/types.ts`: the data types of the server. What is live Bun wiring is
//! not here: `AppContext` and `RouteHandler` (a slice gets `Ctx` of
//! `server-core`), `WSData`, `SocketPrincipal` and `GuestBroadcastFilter`
//! (socket state, the hub and the access gate).

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::shared::types::wire_enum;
pub use crate::shared::types::{
    AskUserQuestionItem, ContentBlock, Project, ToolCall, ToolCallDetail, Topic, TopicsData, TopicsFilter, UnreadData, UserInputSchema, Worktree, WorktreeSource,
};

wire_enum! {
    MessageEndReason {
        Done = "done",
        Stopped = "stopped",
        Error = "error",
        ClosedOutside = "closed-outside",
        CutByRestart = "cut-by-restart",
    }
}

wire_enum! {
    MessageRole {
        User = "user",
        Assistant = "assistant",
    }
}

wire_enum! {
    PlanStatus {
        Approved = "approved",
        Rejected = "rejected",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct StoredMessage {
    pub id: String,
    pub role: MessageRole,
    pub content: String,
    pub timestamp: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    #[serde(rename = "toolCalls", default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
    #[serde(rename = "endReason", default, skip_serializing_if = "Option::is_none")]
    pub end_reason: Option<MessageEndReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocks: Option<Vec<ContentBlock>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub partial: Option<bool>,
    #[serde(rename = "streamedAt", default, skip_serializing_if = "Option::is_none")]
    pub streamed_at: Option<String>,
    #[serde(rename = "planStatus", default, skip_serializing_if = "Option::is_none")]
    pub plan_status: Option<PlanStatus>,
    #[serde(rename = "parentId", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<Option<String>>,
    #[serde(rename = "branchIndex", default, skip_serializing_if = "Option::is_none")]
    pub branch_index: Option<f64>,
    #[serde(rename = "siblingCount", default, skip_serializing_if = "Option::is_none")]
    pub sibling_count: Option<f64>,
    #[serde(rename = "activeBranchIndex", default, skip_serializing_if = "Option::is_none")]
    pub active_branch_index: Option<f64>,
    #[serde(rename = "latencyMs", default, skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<f64>,
    #[serde(rename = "usagePromptTokens", default, skip_serializing_if = "Option::is_none")]
    pub usage_prompt_tokens: Option<f64>,
    #[serde(rename = "usageCompletionTokens", default, skip_serializing_if = "Option::is_none")]
    pub usage_completion_tokens: Option<f64>,
    #[serde(rename = "costCents", default, skip_serializing_if = "Option::is_none")]
    pub cost_cents: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(rename = "cacheReadTokens", default, skip_serializing_if = "Option::is_none")]
    pub cache_read_tokens: Option<f64>,
    #[serde(rename = "cacheCreationTokens", default, skip_serializing_if = "Option::is_none")]
    pub cache_creation_tokens: Option<f64>,
    #[serde(rename = "cacheCreation1hTokens", default, skip_serializing_if = "Option::is_none")]
    pub cache_creation1h_tokens: Option<f64>,
    #[serde(rename = "authorPersonId", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub author_person_id: Option<Option<String>>,
    #[serde(rename = "authorDeviceId", default, deserialize_with = "crate::shared::types::present", skip_serializing_if = "Option::is_none")]
    pub author_device_id: Option<Option<String>>,
    #[serde(rename = "clientMessageId", default, skip_serializing_if = "Option::is_none")]
    pub client_message_id: Option<String>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// `interface ReattachedPartial extends StoredMessage`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ReattachedPartial {
    #[serde(flatten)]
    pub message: StoredMessage,
    #[serde(rename = "reusedBody")]
    pub reused_body: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ThreadLoadOpts {
    #[serde(rename = "withBlocks", default, skip_serializing_if = "Option::is_none")]
    pub with_blocks: Option<bool>,
    #[serde(rename = "withToolCalls", default, skip_serializing_if = "Option::is_none")]
    pub with_tool_calls: Option<bool>,
    #[serde(rename = "withToolOutputs", default, skip_serializing_if = "Option::is_none")]
    pub with_tool_outputs: Option<bool>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ThreadSkeletonNode {
    pub id: String,
    pub partial: bool,
    #[serde(rename = "siblingCount")]
    pub sibling_count: f64,
    #[serde(rename = "activeBranchIndex")]
    pub active_branch_index: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<MessageRole>,
    #[serde(rename = "ctxPrefix", default, skip_serializing_if = "Option::is_none")]
    pub ctx_prefix: Option<bool>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct StreamRetryInfo {
    pub attempt: f64,
    #[serde(rename = "maxAttempts")]
    pub max_attempts: f64,
    #[serde(rename = "delayMs")]
    pub delay_ms: f64,
    pub reason: String,
    pub at: f64,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// The data of a stream in flight. The abort controller, the kept panels, the live tool tails and the replayed blocks are live state of the chat slice.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ActiveStream {
    #[serde(rename = "sessionKey")]
    pub session_key: String,
    #[serde(rename = "startedAt")]
    pub started_at: String,
    #[serde(rename = "isThinking")]
    pub is_thinking: bool,
    #[serde(rename = "lastActivity")]
    pub last_activity: String,
    pub content: String,
    pub thinking: String,
    #[serde(rename = "messageId")]
    pub message_id: String,
    #[serde(rename = "survivesRestart")]
    pub survives_restart: bool,
    #[serde(rename = "brokerKeeps", default, skip_serializing_if = "Option::is_none")]
    pub broker_keeps: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unattended: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shadowed: Option<Box<ActiveStream>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry: Option<StreamRetryInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slow: Option<bool>,
    /// Keys the TypeScript type does not name: kept, so nothing is lost on the way out.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}
