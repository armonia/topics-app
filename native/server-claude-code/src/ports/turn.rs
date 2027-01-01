//! Ports of the `turn` area: what sub-agents, background work, waking turns and
//! the per-session process record ask of code they do not own.
//!
//! The plain types at the top belong to the provider area's decoder
//! (`claude/events.ts`, `claude/row-turn.ts`); they are declared here so the
//! trackers can be public before that port lands.

use std::path::{Path, PathBuf};

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// `StreamLineKind` of `claude/events.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StreamLineKind {
    Compaction,
    Noise,
    RateLimit,
    Partial,
    Result,
    Content,
    Unknown,
}

/// One entry of a `system/background_tasks_changed` snapshot.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BackgroundTaskEntry {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub description: String,
    #[serde(default)]
    pub ambient: bool,
}

/// `PartialToolEvent` of `claude/events.ts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PartialToolEvent {
    ToolStart { index: i64, id: String, name: String },
    InputDelta { index: i64, chunk: String },
    BlockStop { index: i64 },
    ThinkingStart { index: i64 },
    TextDelta { index: i64, text: String },
}

/// `RowTurns` of `claude/row-turn.ts`: where each marked row's turn lies in the store.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RowTurns {
    pub by_row: IndexMap<String, RowTurn>,
    pub notified: bool,
    pub results: Vec<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RowTurn {
    pub from: u64,
    pub end: Option<u64>,
}

/// `ApiRetryMark` of `claude/api-outage.ts`.
#[derive(Debug, Clone, PartialEq)]
pub struct ApiRetryMark {
    pub at: i64,
    pub outage: bool,
    pub attempt: f64,
    pub max_attempts: f64,
    pub delay_ms: f64,
    pub status: String,
}

/// The stream-json decoder (provider area, `claude/events.ts`).
pub trait StreamEvents {
    fn read_background_tasks(&self, event: &Value) -> Option<Vec<BackgroundTaskEntry>>;
    fn read_parent_tool_use_id(&self, event: &Value) -> Option<String>;
    fn decode_partial_stream_event(&self, event: &Value) -> Option<PartialToolEvent>;
    fn parse_tool_input_buffer(&self, buf: &str) -> Option<Map<String, Value>>;
}

/// `partial-tool-input.ts`, `ask-user-detector.ts` and `isSpawnedChildSession`
/// (providers and board slices).
pub trait InputHost {
    /// `PARTIAL_ARGS_EMIT_MS`.
    fn partial_args_emit_ms(&self) -> i64;
    /// `extractPartialToolArgs`: what a call still being written can show.
    fn extract_partial_tool_args(&self, name: &str, buf: &str) -> Option<Map<String, Value>>;
    fn detect_user_input_request(&self, name: &str, input: &Value) -> Option<Value>;
    fn is_spawned_child_session(&self, session_key: &str) -> bool;
}

/// `lib/claude-transcript-path.ts` (core).
pub trait Transcripts {
    fn claude_transcript_path(&self, cwd: &str, session_id: &str) -> PathBuf;
    fn find_claude_transcript(&self, cwd: &str, session_id: &str) -> Option<PathBuf>;
}

/// The session a forked chat's first start forks from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkFrom {
    pub session_id: String,
    pub at_uuid: String,
}

/// What planning a session start asks of other code.
pub trait StartHost: Transcripts {
    /// `restoreSweptTranscript` (`lib/transcript-keeper.ts`).
    fn restore_swept_transcript(&self, workspace: &str, session_id: &str, who: &str);
    /// `readForkOrigin` + `forkStartFor` (`lib/chat-fork*.ts`); `None` when unreadable.
    fn fork_start(&self, session_key: &str, claude_session_id: &str, branch_transcript_exists: bool) -> Option<ForkFrom>;
    /// `hasPriorMessagesInDB` (provider area, `claude/history-replay.ts`).
    fn has_prior_messages(&self, session_key: &str) -> Result<bool, String>;
}

/// `readDispatchBinding(db, key).dispatched` (`services/agent-job-quota.ts`, board).
pub trait Dispatch {
    fn is_dispatched(&self, session_key: &str) -> bool;
}

/// What writing the per-session MCP config asks of other code.
pub trait McpHost {
    /// `topicsHome()` (`services/daemon-state.ts`).
    fn topics_home(&self) -> String;
    /// `issueSessionTokenFile` (`lib/session-token.ts`).
    fn issue_session_token_file(&self, home: &str, session_key: &str) -> Result<(), String>;
    /// `topicsMcpBridgeLaunch` (`lib/topics-mcp-bridge-argv.ts`): command and args.
    fn bridge_launch(&self, flags: &[String]) -> (String, Vec<String>);
    /// `resolveInheritedMcp` (`providers/mcp-inheritance.ts`).
    fn resolve_inherited_mcp(&self) -> InheritedMcp;
    /// `gatewayServerSpec` (`mcp/gateway/session-spec.ts`).
    fn gateway_server_spec(&self, base_url: &str, topics_home: &str) -> Option<Value>;
}

#[derive(Debug, Clone, Default)]
pub struct InheritedMcp {
    /// `None`: do not scope.
    pub servers: Option<Map<String, Value>>,
    pub excluded: Vec<McpExclusion>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct McpExclusion {
    pub name: String,
    pub reason: String,
    pub detail: String,
}

/// The broker client's fire-and-forget surface (bridge area, `AiBridgeClient`).
pub trait BrokerSink: Send + Sync {
    fn write(&self, id: &str, data: &str, mark: Option<&str>);
    fn signal(&self, id: &str, signal: &str);
    fn kill(&self, id: &str);
}

/// `TurnDeadline` of `lib/turn-deadline.ts`.
pub trait TurnDeadline: Send + Sync {
    fn clear(&self);
    fn note_activity(&self);
}

/// `humanHoldReleasedAt` (`lib/human-hold-events.ts`).
pub trait HumanHold {
    fn released_at(&self, session_key: &str) -> Option<i64>;
}

/// `cancelled(cause, detail)` of `providers/stop-reason.ts`: the `TurnEndInfo`.
pub trait StopReasons {
    fn cancelled(&self, cause: &str, detail: Option<&str>) -> Value;
}

/// Where `certs/` lives: the root of the server's checkout.
pub type AppRoot = Path;
