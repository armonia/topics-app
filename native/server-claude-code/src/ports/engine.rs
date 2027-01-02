//! Ports of the `engine` area (`providers/claude-code.ts`): what the provider
//! asks of the broker client (bridge area) and of code owned by other slices.
//!
//! The provider calls these while it holds its lock: no implementation may call
//! back into the provider before returning. Observers and sinks only queue.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value;

use super::provider::{AgentEnv, ClaudeHooks, ClaudeSettings, Credentials, ProviderHold};
use super::turn::{Dispatch, ForkFrom, HumanHold, InputHost, McpHost, StopReasons, Transcripts, TurnDeadline};
use crate::api::{AttachResult, Broker, Error, SessionHandlers, SessionInfo, Sink, SpawnOpts, Task};
use crate::turn::persistent_process::{ClosedWhy, OwedChange};
use crate::turn::woken::WakeTicket;

/// The answer to a spawn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Spawned {
    /// `None`: the program could not be started, its `exit` follows.
    pub pid: Option<i64>,
    /// The daemon handed over a child already running.
    pub resumed: bool,
}

/// What `AiBridgeClient` offers beyond [`Broker`].
///
/// Frames of a session go to the handlers registered for its id. Contract the
/// reattach relies on: every `on_data` of a replay has returned before the
/// attach that asked for it resolves.
pub trait EngineBroker: Broker {
    fn register_handlers(&self, id: &str, handlers: Arc<dyn SessionHandlers>);
    fn unregister(&self, id: &str);
    /// `spawn`: a live session for `id` is resumed instead.
    fn spawn_child<'a>(&'a self, id: &'a str, opts: SpawnOpts) -> Task<'a, Result<Spawned, Error>>;
    /// `attach(id, fromOffset, attempts)`.
    fn attach_from<'a>(&'a self, id: &'a str, from: u64, attempts: Option<u32>) -> Task<'a, Result<AttachResult, Error>>;
    /// `attachWhole`: past the ack cap it waits for the late ack.
    fn attach_whole<'a>(&'a self, id: &'a str, from: u64, attempts: Option<u32>) -> Task<'a, Result<AttachResult, Error>>;
    /// `attachLive`: from the current end; also the offset it attached at.
    fn attach_live<'a>(&'a self, id: &'a str, attempts: Option<u32>) -> Task<'a, Result<(AttachResult, u64), Error>>;
    /// `peekSessions`: one attempt, never recycles the socket.
    fn peek_sessions(&self) -> Task<'_, Result<Vec<SessionInfo>, Error>>;
    /// Sent in call order; `Err` when the frame did not leave.
    fn send_write(&self, id: &str, data: &str, mark: Option<&str>) -> Result<(), Error>;
    fn send_signal(&self, id: &str, signal: &str) -> Result<(), Error>;
    /// Also drops the handlers of `id`.
    fn send_kill(&self, id: &str);
    fn detach(&self, id: &str);
    fn daemon_pid(&self) -> Option<i64>;
    /// Returns the unsubscribe.
    fn on_reconnect(&self, callback: Box<dyn Fn() + Send + Sync>) -> Box<dyn FnOnce() + Send>;
}

/// `BrokerCursor` of `claude/broker-cursor.ts`: the fields its rules read and move.
#[derive(Debug, Clone, Default)]
pub struct Cursor {
    pub session_key: String,
    pub consumed_offset: u64,
    pub alive: bool,
    pub replay_mute: bool,
    pub rewind_from: Option<u64>,
    pub rewind_lost: bool,
    pub aborting: bool,
    /// `stoppedExit` is set.
    pub stopped: bool,
    pub attach_pending: bool,
    pub reattach_live: bool,
}

/// What `closeAfterTail` does once no rewind is in flight.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TailClose {
    /// Nothing past the cursor.
    Now,
    /// There is a tail, and it is not ours to fetch: why.
    Skip { gap: u64, why: &'static str },
    Fetch { from: u64, gap: u64 },
}

/// The offset rules of `claude/broker-cursor.ts` (bridge area). Pure.
pub trait CursorRules: Send + Sync {
    /// `admitFrame`: how many leading bytes to skip and the offset of the rest,
    /// or `None` for none of the frame.
    fn admit_frame(&self, cursor: &mut Cursor, chunk: &[u8], offset: u64) -> Option<(usize, u64)>;
    /// `abandonRewind`.
    fn abandon_rewind(&self, cursor: &mut Cursor);
    fn close_after_tail(&self, cursor: &Cursor, end_offset: Option<u64>) -> TailClose;
}

/// `armTurnDeadline` (`lib/turn-deadline.ts`): fires after `ms` of silence,
/// re-armed every `rearm_ms` while `is_waiting_for_human`. `on_expired` is
/// called from a timer, never from inside `arm`. Dropping the returned handle
/// does not stop the timer: only `clear` does.
pub trait Deadlines: Send + Sync {
    fn arm(
        &self,
        ms: u64,
        rearm_ms: u64,
        is_waiting_for_human: Box<dyn Fn() -> bool + Send + Sync>,
        on_expired: Box<dyn FnOnce() + Send>,
    ) -> Box<dyn TurnDeadline>;
}

/// What a probe of the CLI binary found (`probeBinaryPath`).
#[derive(Debug, Clone, Default)]
pub struct BinaryProbe {
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
}

/// Everything else the provider calls that other slices own.
pub trait EngineHost: Send + Sync {
    /// `isGlobalOrchestratorSession(db, key)`; false when unreadable.
    fn is_global_coordinator(&self, session_key: &str) -> bool;
    /// `cardIdForSession` (`memory/session-card.ts`).
    fn card_id_for_session(&self, session_key: &str) -> Option<String>;
    /// `applyJobQuota`: may change `env`; the quota when one applied.
    fn apply_job_quota(&self, session_key: &str, env: &mut BTreeMap<String, String>) -> Option<u64>;
    /// `permissionModeForAutonomy` (`lib/autonomy-mode.ts`).
    fn permission_mode_for_autonomy(&self, autonomy: &str) -> String;
    /// `PERMISSION_PROMPT_TOOL`.
    fn permission_prompt_tool(&self) -> String;
    /// `agentWorkspaceForSession`.
    fn agent_workspace(&self, session_key: &str, default: Option<&str>) -> String;
    /// `demoteAgentCli`.
    fn demote_agent_cli(&self, session_key: &str, workspace: &str, pid: i64);
    fn hook_script_path(&self) -> Option<String>;
    fn session_worktree_hook_path(&self) -> Option<String>;
    fn delegation_hook_path(&self) -> Option<String>;
    /// `nativeSubagentToolPolicy`: `Some(noDelegation)` for a spawned child.
    fn subagent_policy(&self, session_key: &str) -> Option<bool>;
    /// `topicsAgentSystemPrompt(undefined, undefined, dispatched, true, canDelegate)`.
    fn agent_system_prompt(&self, dispatched: bool, can_delegate: bool) -> String;
    /// `resolveClaudeEffort`.
    fn claude_effort(&self, topic: Option<&str>) -> Option<String>;
    /// `resolveMcpOutputTokens`.
    fn mcp_output_tokens(&self) -> Option<u64>;
    /// `recordCliSlashCommands`.
    fn record_cli_slash_commands(&self, session_key: &str, event: &Value);
    /// `observePlanUsage(readRateLimitUsage(event))`; `reading` may be null.
    fn observe_plan_usage(&self, reading: Value);
    /// `readFastMode` (`providers/fast-mode.ts`).
    fn read_fast_mode(&self, event: &Value) -> Option<Value>;
    /// `sameFastMode`.
    fn same_fast_mode(&self, seen: &Value, previous: Option<&Value>) -> bool;
    /// `fastModeCommand(status, want)`.
    fn fast_mode_command(&self, status: Option<&Value>, want: bool) -> Option<String>;
    /// `fastModeMultiplier(model)`.
    fn fast_mode_multiplier(&self, model: &str) -> Value;
    /// `getSnapshotManager().patchEntry("claude-code", {fastMode})`.
    fn patch_fast_mode(&self, info: Value);
    /// `probeBinaryPath`.
    fn probe_binary<'a>(&'a self, path: &'a str) -> Task<'a, BinaryProbe>;
    /// `handoffFromStore` (`providers/handoff.ts`).
    fn handoff_from_store(&self, session_key: &str) -> Option<String>;
    /// `isHumanHold` (`lib/human-hold.ts`).
    fn is_human_hold(&self, session_key: &str) -> bool;
    fn release_human_hold(&self, session_key: &str, why: &str);
    /// `endAsk` (`lib/ask-user-bridge.ts`).
    fn end_ask(&self, session_key: &str);
    /// `classifyResultEvent` (`providers/stop-reason.ts`): the `TurnEndInfo`.
    fn classify_result_event(&self, event: &Value) -> Value;
    /// `setSessionCliPid` / `clearSessionCliPid` (`providers/session-pids.ts`).
    fn set_session_cli_pid(&self, session_key: &str, pid: i64);
    fn clear_session_cli_pid(&self, session_key: &str);
    /// `consumeFork` (`lib/chat-fork-store.ts`).
    fn consume_fork(&self, session_key: &str);
    /// `restoreSweptTranscript` (`lib/transcript-keeper.ts`).
    fn restore_swept_transcript(&self, workspace: &str, session_id: &str, who: &str);
    /// `readForkOrigin` + `forkStartFor`.
    fn fork_start(&self, session_key: &str, claude_session_id: &str, branch_transcript_exists: bool) -> Option<ForkFrom>;
    /// `lastMainAssistant(jsonl)` or `mainAssistantForText(jsonl, atText)`
    /// (`lib/chat-fork.ts`): `(uuid, text)`.
    fn main_assistant(&self, jsonl: &str, at_text: Option<&str>) -> Option<(String, String)>;
    /// `CLAUDE_NEWEST.sonnet` (`shared/claude-model-id.ts`).
    fn newest_sonnet_id(&self) -> String;
    /// `liveModelIds()` (`providers/native/model-catalog.ts`).
    fn live_model_ids(&self) -> Task<'_, Vec<String>>;
    /// `declaredWindows(cachedClaudeModels, cachedLiveModels())`.
    fn declared_windows(&self, cli_models: &[String]) -> BTreeMap<String, u64>;
    /// The chat's queue of messages for the running turn; `None`: no turn takes them.
    fn turn_steer(&self) -> Option<topics_server_chat::api::TurnSteer> {
        None
    }
}

/// The server's answer to a turn the CLI opened by itself.
pub enum WokenAnswer {
    /// The observer returned `false`, or nobody observes.
    Declined,
    /// An adoption is on its way (`adopt_woken_turn`, or `abandon_wake`).
    Pending,
    /// Adopted on the spot.
    Adopt { sink: Sink, row_id: Option<String> },
}

/// The static observers of `ClaudeCodeProvider`.
pub trait EngineObservers: Send + Sync {
    /// `observeWokenTurns`. `events` are the `WakeEvent`s, keys as in Bun.
    fn woken_turn(&self, _session_key: &str, _events: Vec<Value>, _ticket: WakeTicket) -> Result<WokenAnswer, Error> {
        Ok(WokenAnswer::Declined)
    }
    fn turn_released(&self, _session_key: &str) {}
    fn cli_turn(&self, _session_key: &str, _open: bool) {}
    fn background_closed(&self, _session_key: &str, _tasks: &[String], _why: ClosedWhy, _cron: bool) {}
    /// `cause`: `reaper`, `lifetime-cap` or `cli-exit`.
    fn process_ended(&self, _session_key: &str, _cause: &'static str, _by_person: bool) {}
    fn background_changed(&self, _session_key: &str) {}
    fn config_owed(&self, _session_key: &str, _changes: &[OwedChange]) {}
}

/// Nobody observes.
pub struct NoObservers;
impl EngineObservers for NoObservers {}

/// The ports the provider is built on.
#[derive(Clone)]
pub struct EngineDeps {
    pub broker: Arc<dyn EngineBroker>,
    pub cursor: Arc<dyn CursorRules>,
    pub deadlines: Arc<dyn Deadlines>,
    pub host: Arc<dyn EngineHost>,
    pub observers: Arc<dyn EngineObservers>,
    pub input: Arc<dyn InputHost + Send + Sync>,
    pub transcripts: Arc<dyn Transcripts + Send + Sync>,
    pub mcp: Arc<dyn McpHost + Send + Sync>,
    pub dispatch: Arc<dyn Dispatch + Send + Sync>,
    pub holds: Arc<dyn HumanHold + Send + Sync>,
    pub stops: Arc<dyn StopReasons + Send + Sync>,
    pub hooks: Arc<dyn ClaudeHooks>,
    pub agent_env: Arc<dyn AgentEnv>,
    pub api_hold: Arc<dyn ProviderHold>,
    pub credentials: Arc<dyn Credentials>,
    pub settings: Arc<dyn ClaudeSettings>,
    /// Root of the server's checkout (where `certs/` lives).
    pub app_root: PathBuf,
    /// `None`: no database (early bootstrap).
    pub db: Option<topics_server_core::Db>,
}
