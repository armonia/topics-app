//! What area `processes` needs from parts owned by other cards.

use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};

use super::agent_tool_children::PsRow;

/// `server/lib/process-tree.ts` (card "nodes").
pub trait ProcessTreePort {
    /// `killProcessTree`: the pid and its descendants, with the identity guard.
    fn kill_process_tree(&self, pid: i64);
    /// `readProcTableText`: the stdout of `argv`, `None` past the deadline.
    fn read_proc_table_text(&self, argv: &[&str], timeout_ms: u64) -> Option<String>;
}

/// `scripts/lib/shell-exec-text.ts` (card "nodes"): the text a shell would execute.
pub trait ShellTextPort {
    /// `None` when it throws: the command is then read as it is.
    fn shell_exec_text(&self, command: &str) -> Option<String>;
}

/// `server/lib/command-process.ts` and `server/lib/file-tail.ts`.
pub trait CommandFilesPort {
    fn read_exit_code(&self, exit_path: &str) -> Option<i64>;
    fn ended_while_away(&self, exit_path: &str, log_path: &str, started_at: &str) -> String;
    /// `readFileEnd(path, max)?.text`.
    fn read_file_end(&self, path: &str, max_bytes: usize) -> Option<String>;
}

/// A frame of `ctx.broadcastToAll`.
pub trait FramePort {
    fn broadcast(&self, frame: serde_json::Value);
}

/// `server/services/mem-signal.ts` (card "nodes"): the reading and its wording.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwapVerdict {
    pub sustained: bool,
    pub pages_read_back_per_s: Option<f64>,
    #[serde(rename = "debtGBPerMin")]
    pub debt_gb_per_min: Option<f64>,
    #[serde(default)]
    pub swap_pct: Option<f64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeldMemory {
    #[serde(rename = "heldGB")]
    pub held_gb: Option<f64>,
}

pub trait MemSignalPort {
    /// `signed(n)` with one decimal.
    fn signed(&self, n: Option<f64>) -> String;
    fn swap_signs(&self, verdict: &SwapVerdict) -> String;
    fn swap_reason_it(&self, verdict: &SwapVerdict) -> String;
}

/// `server/services/swap-freeze-ledger.ts` (card "agents-around").
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LedgerPidRef {
    pub pid: i64,
    pub lstart: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerGroupRef {
    pub pgid: i64,
    pub leader_lstart: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LedgerBatch {
    pub groups: Vec<LedgerGroupRef>,
    pub pids: Vec<LedgerPidRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerTreeHead {
    pub tree_id: String,
    pub session_key: String,
    pub frozen_at: i64,
    pub root: LedgerPidRef,
}

pub trait LedgerPort {
    fn begin(&mut self, tree: LedgerTreeHead);
    fn add_batch(&mut self, tree_id: &str, batch: LedgerBatch);
    fn release(&mut self, tree_id: &str);
    fn freeze_count(&mut self, root: &LedgerPidRef) -> i64;
    fn bump_count(&mut self, root: &LedgerPidRef, at: i64) -> i64;
    fn prune_counts(&mut self, alive: &dyn Fn(i64) -> bool);
}

/// The process table readings and the signals of the swap freezer.
pub trait FreezerProcesses {
    fn process_table(&mut self) -> Option<Vec<PsRow>>;
    fn footprint_kb(&mut self, pid: i64) -> Option<f64>;
    fn resident_kb(&mut self, pid: i64) -> Option<f64>;
    /// `None` when `ps` did not answer at all.
    fn lstart_of(&mut self, pids: &[i64]) -> Option<HashMap<i64, String>>;
    fn stat_of(&mut self, pids: &[i64]) -> Option<BTreeMap<i64, String>>;
    /// A negative pid is a process group. A failure is ignored.
    fn signal(&mut self, pid: i64, stop: bool);
    fn xpc_service_pids(&mut self, app_pid: i64, app_command: &str, table: &[PsRow]) -> Vec<i64>;
    /// `None` when `lsof` did not answer: not the same as "nobody".
    fn outside_peers(&mut self, pids: &[i64]) -> Option<Vec<i64>>;
}

/// `server/lib/ripresa-boot.ts`, `background-notice.ts`, `shared/message-blob.ts`,
/// `wake-breaker.ts` and the cloud node test: the verdicts `countLosses` reads.
pub trait ResumeRulesPort {
    fn last_recent_messages(&self, db: &topics_server_core::rusqlite::Connection, now_ms: i64) -> Vec<MessageRow>;
    fn previous_conversation_row(&self, db: &topics_server_core::rusqlite::Connection, row: &MessageRow) -> Option<MessageRow>;
    /// `JSON.parse(decodeCol(raw) ?? "null")`, `Null` when it throws.
    fn parse_blocks(&self, raw: &MessageRow) -> serde_json::Value;
    fn is_background_notice_row(&self, blocks: &serde_json::Value) -> bool;
    /// The whole of `resumeVerdict` for this row, with the card hold and the traces it reads.
    fn resume_verdict(&self, db: &topics_server_core::rusqlite::Connection, row: &MessageRow, blocks: &serde_json::Value, topic_id: &str, now_ms: i64) -> String;
    /// `beatClosesWindow(lastFailureAt, nodeOwnBeat(..), now)`.
    fn beat_closes_window(&self, last_failure_at: i64, base_url: Option<&str>, last_heartbeat_at: &str, now_ms: i64) -> bool;
}

#[derive(Debug, Clone, Default)]
pub struct MessageRow {
    pub session_key: String,
    pub id: String,
    pub role: String,
    pub timestamp: String,
    pub blocks: Option<Vec<u8>>,
}

/// Sizes and estimates of sub-agents: `providers/native-usage-registry.ts`,
/// `db/session-context.ts`, `usage/context-window.ts`, `services/transcript-usage.ts`,
/// `lib/claude-transcript-path.ts`, `shared/task-countdown.ts`.
pub trait UsagePort {
    fn read_native_usage(&self, session_key: &str) -> Option<SessionUsage>;
    /// `classifyContext(measured.usedTokens, windowForMeasure(measured, model))`.
    fn measured_context(&self, session_key: &str, model: Option<&str>) -> Option<ContextSize>;
    fn find_claude_transcript(&self, cwd: &str, claude_session_id: &str) -> Option<String>;
    /// The totals of a transcript and the context of its last call.
    fn read_transcript(&self, path: &str) -> (SessionUsage, Option<ContextSize>);
    /// `estimateBasis`, passed on as it comes.
    fn estimate_basis(&self, agent_ms: &[f64]) -> Option<serde_json::Value>;
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionUsage {
    pub billable_tokens: i64,
    pub cache_read_tokens: i64,
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct ContextSize {
    pub used: i64,
    pub size: i64,
    pub estimated: bool,
}

/// `services/node-client.ts`.
pub trait NodeClientPort {
    /// `createRun`: the id of the run.
    fn create_run(&self, base_url: &str, token: &str, body: &serde_json::Value) -> Result<String, String>;
    fn base_url_of(&self, machine_id: &str) -> Option<String>;
    fn token_of(&self, machine_id: &str) -> Option<String>;
}

/// `providers/session-pids.ts` (card "providers").
pub trait SessionPidsPort {
    fn list_session_cli_pids(&self) -> Vec<(String, i64)>;
}

/// The terminals route: Topics' own PTYs.
pub trait TopicsTerminalsPort {
    fn topics(&self) -> Option<Vec<super::live_terminals::LiveTerminal>>;
    fn topics_screen(&self, session_id: &str) -> Result<Option<String>, String>;
    fn topics_send(&self, session_id: &str, data: &str) -> bool;
}

/// Everything the swap freezer reaches: the machine, the ledger, the memory
/// wording and the sessions of the server.
pub trait FreezerWorld: FreezerProcesses + LedgerPort + MemSignalPort {
    fn now(&self) -> i64;
    fn sessions(&self) -> Vec<super::agent_tool_children::AgentSessionRef>;
    fn natives(&self) -> Vec<super::agent_tool_children::NativeCommandRef>;
    fn guard_roles(&self, rows: &[PsRow]) -> super::agent_tool_children::GuardRoles;
    fn log(&mut self, line: String);
    /// Turns of agents plus check runs in flight; `None` = unknown, no limit.
    fn our_work_in_flight(&self) -> Option<usize>;
    /// The card's thread.
    fn note(&mut self, task_id: &str, text: &str);
    fn announce(&mut self, event: super::swap_freeze::FreezeEvent);
    /// Waits a moment, a twentieth of a second. `false`: this world does not wait.
    fn wait_a_moment(&mut self) -> bool {
        false
    }
    /// Stops and re-arms a native command's own deadline, and tells the agent.
    fn on_freeze_tree(&mut self, root: &super::agent_tool_children::ToolRoot);
    fn on_thaw_tree(&mut self, root: &super::agent_tool_children::ToolRoot, frozen_ms: i64);
}
