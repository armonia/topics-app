//! What this crate needs from files that belong to other cards. Each part of the
//! crate declares its own traits in its own section; the host implements them.

// ---- shell and guards ------------------------------------------------------



// ---- tools -----------------------------------------------------------------



// ---- engine (loop, compaction, history) ------------------------------------



// ---- access and MCP --------------------------------------------------------



// ---- session (provider, detached turns) ------------------------------------



// ---- sub-agents ------------------------------------------------------------

use std::future::Future;
use std::pin::Pin;

use serde_json::Value;

use crate::subagent::types::{ChildRef, ExitInfo, NewSubagent, Outcome, StoredMessage, SubAgentResult, SubagentRow, Topic, UsageRow};

pub type PortFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

/// A refusal of the host's database or chat layer. `busy` is SQLite's "locked
/// by another connection": transient, so whoever can tries again.
#[derive(Debug, Clone, PartialEq)]
pub struct HostError {
    pub busy: bool,
    pub message: String,
}

impl std::fmt::Display for HostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// `lib/subagent-store.ts`, the one writer of `subagents` and of the two turn
/// tables. Like it, no method fails: a read that cannot answer says nothing is
/// there. `set_state`, `add_pending_result` and `clear_pending_result` announce
/// the change to the parent chat, as the TypeScript ones do.
pub trait SubagentStore: Send + Sync {
    fn get(&self, id: &str) -> Option<SubagentRow>;
    fn by_session_key(&self, session_key: &str) -> Option<SubagentRow>;
    /// Running children, oldest first: of one parent, or all.
    fn running(&self, parent_session_key: Option<&str>) -> Vec<SubagentRow>;
    /// Native children that are not `running` and have a chat.
    fn ended_native(&self) -> Vec<SubagentRow>;
    fn insert(&self, row: &NewSubagent);
    fn move_to_engine(&self, id: &str, session_key: &str, tools: Option<&[String]>, model: Option<&str>);
    fn runtime_reason(&self, id: &str) -> Option<String>;
    fn is_engaged(&self, id: &str) -> bool;
    fn is_adopted(&self, id: &str) -> bool;
    fn depth(&self, session_key: &str) -> u32;
    fn set_state(&self, id: &str, state: &str);
    fn mark_turn_reported(&self, id: &str, turn: i64);
    /// `false`: this turn was reported already.
    fn claim_turn_report(&self, id: &str, turn_id: &str, status: &str) -> bool;
    fn record_turn_started(&self, id: &str, turn_id: &str);
    fn last_unreported_turn(&self, id: &str) -> Option<String>;
    fn turn_was_reported(&self, id: &str, turn_id: &str) -> bool;
    fn last_reported_status(&self, id: &str) -> Option<String>;
    /// `subagent_started_turns.started_at`: `None` when it cannot be read,
    /// `Some(None)` when there is no row.
    fn turn_started_at(&self, id: &str, turn_id: &str) -> Option<Option<String>>;
    fn add_pending_result(&self, id: &str, result: &SubAgentResult);
    fn mark_pending_row_written(&self, id: &str, turn: i64, status: &str);
    fn clear_pending_result(&self, id: &str, turn: i64, status: &str);
    fn parent_has_pending_results(&self, parent_session_key: &str) -> bool;
    fn all_pending_results(&self) -> Vec<(SubagentRow, Vec<SubAgentResult>)>;
}

/// What the chat route answered to a child's turn.
pub struct RouteResponse {
    pub status: u16,
    /// The `error` string of a JSON refusal.
    pub error: Option<String>,
    /// Resolves when the stream of the turn is over; `Err` when reading it failed.
    pub stream: Option<PortFuture<Result<(), String>>>,
}

/// The server, as `NativeSubagentDeps` lends it, plus the few functions of
/// other files a native child needs.
pub trait NativeHost: Send + Sync {
    /// `POST /api/chat` with one user message; `Ok(None)`: no route answered.
    fn send_turn(&self, session_key: &str, text: &str, client_message_id: &str) -> PortFuture<Result<Option<RouteResponse>, String>>;
    /// `POST /api/chat/abort` signed as the person's Stop (`internalAbortRequest`).
    fn abort_turn(&self, session_key: &str) -> PortFuture<Result<(), String>>;
    fn is_busy(&self, session_key: &str) -> bool;
    fn topic_by_session_key(&self, session_key: &str) -> Result<Option<Topic>, HostError>;
    /// Persist a chat and tell the windows.
    fn save_topic(&self, topic: &Topic, created: bool) -> Result<(), HostError>;
    fn load_messages(&self, session_key: &str) -> Vec<StoredMessage>;
    /// The engine can take a turn now.
    fn engine_ready(&self) -> bool;
    /// `None`: the host has no archive door, the flag is saved instead.
    fn archive(&self, _topic: &Topic) -> Option<Result<(), HostError>> {
        None
    }
    fn reopen(&self, _topic: &Topic) -> Option<Result<(), HostError>> {
        None
    }
    fn background_work(&self, _session_key: &str) -> bool {
        false
    }
    fn stop_background_work(&self, _session_key: &str) {}
    fn stop_orphan_servers(&self, _session_key: &str) {}
    fn cut_turn_resumable(&self, _session_key: &str) -> PortFuture<bool> {
        Box::pin(std::future::ready(false))
    }
    fn log(&self, _message: &str) {}
    /// Close the PTY of a CLI child (the terminal router's door).
    fn stop_cli_child(&self, _id: &str) {}
    /// `subagent-migration.ts#migratedChildPromptFor`.
    fn migrated_prompt(&self, row: &SubagentRow, input: &str) -> PortFuture<Result<String, String>>;
    /// `agent-profiles.ts#profileInstructions` of the profile at `path`.
    fn profile_instructions(&self, path: &str) -> Option<String>;
    /// `subagent-tool-policy.ts#engineToolsOfProfile`.
    fn engine_tools(&self, tools: Option<&[String]>) -> Option<Vec<String>>;
}

/// The terminal router and the other services `subagent-runtime.ts` leans on.
pub trait RuntimeHost: Send + Sync {
    fn live_children(&self) -> Vec<ChildRef>;
    /// The child's real transcript id, once it can be found.
    fn adopt_transcript_id(&self, _child: &mut ChildRef) {}
    fn read_lines(&self, child: &ChildRef) -> PortFuture<Option<Vec<String>>>;
    fn branch_of(&self, cwd: &str) -> Option<String>;
    /// Close the child's PTY through the idle park's gates; `before_kill` runs
    /// once the gates said yes.
    fn park(&self, child: &ChildRef, idle_ms: i64, before_kill: &dyn Fn()) -> bool;
    fn broadcast(&self);
    /// A handler for results of chat parents is wired.
    fn has_result_handler(&self) -> bool;
    fn deliver_result(&self, info: ExitInfo) -> Result<(), String>;
    /// `subagent-wait-events.ts`: the parent's sub-agents changed.
    fn wait_changed(&self, _parent_session_key: &str) {}
    /// The machine gate and `admitLocalChild`: why not, or `None` after taking
    /// the reservation.
    fn admit_local_child(&self, parent_session_key: &str, live_here: usize) -> Option<String>;
    /// The default model of a provider (the first registered when `None`).
    fn default_model(&self, _provider: Option<&str>) -> Option<String> {
        None
    }
    /// `subagent-stale-sweep.ts`: results owed long enough to be sent again,
    /// with their parent chats.
    fn stale_results(&self) -> Vec<(SubAgentResult, String)> {
        Vec::new()
    }
    fn reset_stale_sweep(&self) {}
    /// `terminal_sessions` rows of dormant sub-agents: id and `created_at`.
    fn dormant_child_rows(&self) -> Vec<(String, Option<String>)> {
        Vec::new()
    }
    fn delete_terminal_row(&self, _id: &str) {}
}

/// One line of a CLI transcript as `parseJsonlLine` classifies it.
#[derive(Debug, Clone, Default)]
pub struct TranscriptEvent {
    /// `assistant`, `tool_use`, ...
    pub kind: String,
    pub raw: Value,
    pub name: Option<String>,
    pub input: Option<Value>,
}

/// The transcript of a child folded as far as it was read (`TranscriptTally`
/// over a `FileTail`).
pub trait ChildTally: Send {
    /// Bytes read so far.
    fn offset(&self) -> u64;
    /// Fold what was appended since the last read.
    fn read_appended(&mut self);
    fn prompts(&self) -> i64;
    fn model(&self) -> Option<String>;
    fn awaits_background(&self) -> bool;
    fn forget_turns(&mut self, up_to: i64);
    /// `pendingTallyTurns`.
    fn pending_turns(&self, turns_reported: i64, seeded_at: Option<f64>, now: i64, undelivered_reported: bool) -> Vec<(i64, Outcome)>;
    fn turn_duration_ms(&self, turn: i64) -> Option<i64>;
}

/// The arguments of `endingChildTurn`.
#[derive(Debug, Clone, Copy)]
pub struct Ending<'a> {
    pub turns_reported: i64,
    pub undelivered_reported: bool,
    /// `exited`, `stopped`, `closed`, `swept`, `lost` or `reloaded`.
    pub ending: &'a str,
    pub exit_code: Option<i64>,
}

/// `subagent-result.ts`, `claude-transcript-path.ts` and the line parsing of
/// `claude-session-state.ts`.
pub trait ChildTranscripts: Send + Sync {
    fn path(&self, cwd: &str, claude_session_id: &str) -> String;
    fn open(&self, path: &str) -> Box<dyn ChildTally>;
    fn ending_turn(&self, lines: Option<&[String]>, ending: Ending<'_>) -> Option<(i64, Outcome)>;
    fn child_model(&self, lines: &[String]) -> Option<String>;
    fn turn_duration_ms(&self, lines: &[String], turn: i64) -> Option<i64>;
    fn parse_line(&self, line: &str) -> Option<TranscriptEvent>;
    /// The last `max_bytes` of a file (`readFileEnd`).
    fn read_end(&self, path: &str, max_bytes: u64) -> Option<String>;
}

/// What the spend accounting needs of the usage card.
pub trait SpendHost: Send + Sync {
    /// Insert into `usage_records`.
    fn file_usage_row(&self, row: &UsageRow) -> Result<(), HostError>;
    /// The shared project quota reading: `(points7d, weighted7d)` per project,
    /// `None` while there is none.
    fn quota_reading(&self) -> Option<Vec<(Option<f64>, f64)>>;
}


