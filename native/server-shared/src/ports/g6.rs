//! What group g6 (questions, holds, sub-agents, live work) asks of code owned
//! elsewhere. Each trait names the TypeScript file it stands in for.

use serde_json::Value;
use topics_server_core::rusqlite::types::ValueRef;


/// The injected clock of the in-memory state.
pub trait Clock: Send + Sync {
    /// `Date.now()`.
    fn now_ms(&self) -> i64;
}

/// The system clock.
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_ms(&self) -> i64 {
        topics_server_core::js::now_ms()
    }
}

/// `server/lib/sqlite-busy.ts` (`writeWhenFree`): run `write` now and, if the
/// database is busy, again later.
pub trait BusyWrites: Send + Sync {
    fn write_when_free(&self, label: &str, write: Box<dyn FnMut() -> Result<(), String> + Send>);
}

/// The wall clock of an instant in the person's zone.
#[derive(Clone, Copy, Debug)]
pub struct WallTime {
    pub year: i64,
    pub month: u32,
    pub day: u32,
    pub hour: u32,
    pub minute: u32,
}

/// `server/lib/device-time-zone.ts` (`zonedParts` in `deviceTimeZone()`).
pub trait ZonedClock: Send + Sync {
    fn zoned_parts(&self, ms: f64) -> WallTime;
}

/// `server/lib/permission-bridge.ts`.
pub trait PermissionBridge: Send + Sync {
    fn pending_permission_age_ms(&self, session_key: &str, now: i64) -> Option<i64>;
    fn cancel_permissions_for_session(&self, session_key: &str, reason: &str);
    /// `PERMISSION_TTL_MS`.
    fn permission_ttl_ms(&self) -> i64;
}

/// One reading of the five-hour window.
#[derive(Clone, Copy, Debug)]
pub struct FiveHourReading {
    pub utilization: f64,
    pub resets_at_ms: Option<f64>,
    pub observed_at_ms: f64,
}

/// `server/usage/quota-readings.ts` (`currentFiveHour`).
pub trait QuotaReadings: Send + Sync {
    fn current_five_hour(&self, now_ms: f64, rotating: bool) -> Option<FiveHourReading>;
}

/// `server/providers/native/base-url.ts` (`anthropicBaseUrl`).
pub trait AnthropicBaseUrl: Send + Sync {
    fn anthropic_base_url(&self) -> String;
}

/// `shared/message-blob.ts` (`decodeCol`): a column that may be zstd-compressed.
pub trait MessageBlob {
    fn decode_col(&self, value: ValueRef<'_>) -> Result<Option<String>, String>;
}

/// What a background notice needs of `AppContext`.
pub trait NoticeContext: Send + Sync {
    /// `activeStreams.has(sessionKey)`.
    fn has_active_stream(&self, session_key: &str) -> bool;
    /// `appendLocalMessage(sessionKey, role, content, undefined, blocks)`; the row's id.
    fn append_local_message(&self, session_key: &str, role: &str, content: &str, blocks: &[Value]) -> Result<String, String>;
    /// `broadcastToAll`.
    fn broadcast_to_all(&self, frame: Value);
}

/// `server/lib/chat-tools.ts` (`readChatTools`). `Err` when the list may exist
/// and cannot be read.
pub trait ChatTools {
    fn read_chat_tools(&self, session_key: &str) -> Result<Option<Vec<String>>, String>;
}

/// `server/lib/subagent-wait-events.ts` (`noteSubagentWaitChanged`). Never fails.
pub trait SubagentWaitEvents {
    fn note_subagent_wait_changed(&self, parent_session_key: Option<&str>);
}

/// What the roster frame reads of `server/routes/terminal-state.ts` and of
/// `childPhase` (`server/lib/subagent-runtime.ts`).
pub trait TerminalRoster {
    /// The live sessions as objects with the fields of `TerminalSession`.
    fn sessions(&self) -> Vec<Value>;
    fn socket_count(&self, id: &str) -> usize;
    fn busy(&self, id: &str) -> Option<bool>;
    /// `None` is JavaScript `undefined`.
    fn child_phase(&self, id: &str) -> Option<Value>;
}

/// `worktreeStore.getByAbsPath(cwd)?.branchName` (card of the worktrees).
pub trait WorktreeBranches: Send + Sync {
    fn branch_at(&self, abs_path: &str) -> Result<Option<String>, String>;
}

/// `shared/board-questions.ts` (`pendingQuestionComment`, `parseQuestionBlock`).
pub trait BoardQuestions {
    /// The `content` of the pending question comment.
    fn pending_question_comment(&self, comments: &[Value]) -> Option<String>;
    /// The `question` of the block in `text`.
    fn parse_question_block(&self, text: &str) -> Option<String>;
}

/// `shared/ask-class.ts` (group g3 of this crate).
pub trait AskClasses {
    /// `parseAskClass(raw) !== null`.
    fn has_ask_class(&self, raw: Option<&str>) -> bool;
    /// `readList`.
    fn read_list(&self, raw: &str) -> Vec<Value>;
}

/// `shared/workflow.ts` (group g5 of this crate).
pub trait Workflow {
    fn awaits_human(&self, task: &Value) -> bool;
}

/// `crypto.randomUUID()`.
pub trait IdSource {
    fn new_id(&self) -> String;
}

