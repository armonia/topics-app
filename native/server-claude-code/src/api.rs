//! The public surface of the crate: the shared types and the three services the
//! rest of the server calls (the broker client, the session tracker, the
//! provider). Payloads that travel to clients or into the database as free JSON
//! stay [`serde_json::Value`], so their key order is Bun's.

use std::collections::BTreeMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
pub use serde_json::Value;

/// A future a service method returns, so the traits stay object safe.
pub type Task<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

/// An error with the message Bun would have thrown.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error(pub String);

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Error {}

// ---------------------------------------------------------------- broker (ai-bridge)

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolSpec {
    pub key: String,
    pub max: u32,
    pub lifetime: u32,
}

/// `SpawnOpts` of `scripts/lib/bridge/ai-bridge-types.ts`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnOpts {
    pub cli_path: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub env: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pool: Option<PoolSpec>,
}

/// What a session's child writes, delivered in order.
pub trait SessionHandlers: Send + Sync {
    /// An stdout NDJSON chunk starting at byte `offset` of the durable store.
    fn on_data(&self, chunk: &[u8], offset: u64);
    fn on_stderr(&self, _chunk: &[u8]) {}
    /// `code` `None`: signal or error. `end_offset` `None`: an old daemon.
    fn on_exit(&self, _code: Option<i32>, _end_offset: Option<u64>) {}
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachResult {
    pub end_offset: u64,
    pub alive: bool,
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub missing: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_data_at: Option<i64>,
    pub protocol: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub id: String,
    pub pid: i64,
    pub alive: bool,
    pub exit_code: Option<i32>,
    pub end_offset: u64,
    pub created_at: i64,
}

// ---------------------------------------------------------------- session state

/// `ClaudeSessionPhase` of `shared/types.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Phase {
    Starting,
    Running,
    ToolRunning,
    AwaitingUser,
    AwaitingApproval,
    Watching,
    Paused,
    Dormant,
    Completed,
    Error,
    Crashed,
}

/// `ClaudeSessionState` of `shared/types.ts`: the row and the frame.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionState {
    pub session_key: Option<String>,
    pub claude_session_id: String,
    pub phase: Phase,
    pub phase_updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_started_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jsonl_path: Option<String>,
    pub jsonl_offset: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub import_offset: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_approval: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_tool: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_hook_at: Option<i64>,
    pub rev: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub monitor_armed: Option<bool>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// `IngestResult` of the tracker.
#[derive(Debug, Clone, PartialEq)]
pub enum IngestResult {
    Ok { state: Box<SessionState>, changed: bool },
    UnknownSession(String),
    RateLimited(String),
    Duplicate(String),
    Stale(String),
    UnknownEvent(String),
}

// ---------------------------------------------------------------- provider

/// `ClaudeCodeProviderConfig`, as the settings hand it over.
#[derive(Debug, Clone, Default)]
pub struct ProviderConfig {
    pub cli_path: Option<String>,
    pub model: Option<String>,
    pub workspace: Option<String>,
    /// Every other key of the configuration, untouched.
    pub extra: serde_json::Map<String, Value>,
}

/// Why a caller cancels a turn (`AbortReason`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AbortReason {
    User,
    Watchdog,
    ServerShutdown,
    Stall,
    Superseded,
    WallClock,
}

impl AbortReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Watchdog => "watchdog",
            Self::ServerShutdown => "server-shutdown",
            Self::Stall => "stall",
            Self::Superseded => "superseded",
            Self::WallClock => "wall-clock",
        }
    }
}

/// One call of the `StreamHandler` Bun's chat route implements: `method` is the
/// callback name (`onTextDelta`, `onToolStart`, ...), `args` its arguments.
#[derive(Debug, Clone, PartialEq)]
pub struct StreamEvent {
    pub method: &'static str,
    pub args: Vec<Value>,
}

pub trait StreamSink: Send + Sync {
    /// Only queues: it must not call back into the provider.
    fn emit(&self, event: StreamEvent);
    /// Whether this handler implements an optional callback: the provider
    /// behaves differently without some of them.
    fn handles(&self, _method: &str) -> bool {
        true
    }
}

pub type Sink = Arc<dyn StreamSink>;

/// What `sendChat` takes besides the text.
#[derive(Debug, Clone, Default)]
pub struct SendOptions {
    pub run_id: Option<String>,
    /// The remaining options of `sendChat`, keys as in Bun.
    pub options: serde_json::Map<String, Value>,
}

/// How a `reattach` ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reattach {
    Completed,
    Live,
    AwaitingInput,
    Dead,
}

/// What a background process of a session is doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackgroundState {
    Running,
    WakeQueued,
    None,
}

// ---------------------------------------------------------------- services

/// The client of the broker that keeps the CLI processes alive across restarts.
pub trait Broker: Send + Sync {
    fn spawn<'a>(&'a self, id: &'a str, opts: SpawnOpts, handlers: Arc<dyn SessionHandlers>) -> Task<'a, Result<i64, Error>>;
    fn attach<'a>(&'a self, id: &'a str, from_offset: u64, handlers: Arc<dyn SessionHandlers>) -> Task<'a, Result<AttachResult, Error>>;
    fn write<'a>(&'a self, id: &'a str, data: &'a str) -> Task<'a, Result<(), Error>>;
    fn signal<'a>(&'a self, id: &'a str, signal: &'a str) -> Task<'a, Result<(), Error>>;
    fn kill<'a>(&'a self, id: &'a str) -> Task<'a, Result<(), Error>>;
    fn list<'a>(&'a self) -> Task<'a, Result<Vec<SessionInfo>, Error>>;
}

/// The phase machine of every Claude session, chat or terminal.
pub trait SessionTracker: Send + Sync {
    fn ingest_hook(&self, payload: &Value, now: Option<i64>) -> IngestResult;
    fn note_pty_crash(&self, claude_session_id: &str, exit_code: i32, now: Option<i64>) -> bool;
    fn note_dormant(&self, claude_session_id: &str, now: Option<i64>) -> bool;
    fn note_pty_activity(&self, claude_session_id: &str, now: Option<i64>) -> bool;
    fn note_watch_delivered(&self, session_key: &str, now: Option<i64>) -> bool;
    fn ingest_transcript_line(&self, claude_session_id: &str, line: &str, now: Option<i64>) -> bool;
    fn register_terminal_session(&self, claude_session_id: &str, cwd: Option<&str>, now: Option<i64>);
    fn drop_terminal_session(&self, claude_session_id: &str);
    fn reap_once(&self, now: Option<i64>) -> usize;
    fn list_sessions(&self) -> Vec<SessionState>;
    fn get_session(&self, claude_session_id: &str) -> Option<SessionState>;
    fn get_session_by_key(&self, session_key: &str) -> Option<SessionState>;
    fn recover_from_jsonl(&self, now: Option<i64>) -> usize;
    fn tail_once(&self, now: Option<i64>) -> usize;
    fn import_once(&self, now: Option<i64>) -> usize;
    fn sync_import_offset_to_end(&self, session_key: &str) -> bool;
}

/// `ClaudeCodeProvider`, as the chat and the board call it.
pub trait ClaudeCode: Send + Sync {
    fn start(&self);
    fn stop(&self) -> Task<'_, ()>;
    fn connected(&self) -> bool;
    fn send_chat<'a>(&'a self, session_key: &'a str, text: &'a str, sink: Sink, options: SendOptions) -> Task<'a, Result<(), Error>>;
    fn abort<'a>(&'a self, session_key: &'a str, reason: AbortReason) -> Task<'a, ()>;
    fn reattach<'a>(&'a self, session_key: &'a str, sink: Sink, row_id: Option<String>) -> Task<'a, Reattach>;
    fn resume_with_tool_response<'a>(&'a self, session_key: &'a str, tool_call_id: &'a str, response: Value) -> Task<'a, Result<(), Error>>;
    fn reset_session<'a>(&'a self, session_key: &'a str) -> Task<'a, ()>;
    fn has_live_session<'a>(&'a self, session_key: &'a str) -> Task<'a, bool>;
    fn is_turn_process_alive(&self, session_key: &str) -> bool;
    fn has_background_work(&self, session_key: &str) -> bool;
    fn background_state(&self, session_key: &str) -> BackgroundState;
    fn background_work_detail(&self, session_key: &str) -> Option<Value>;
}
