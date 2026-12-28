//! What `processes` needs from other slices.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::time::Duration;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// `lib/git-ceiling.ts` (worktrees): the environment a spawn gets instead of
/// the one asked for, when `argv` is a git write that could climb to a parent
/// repository. `None` keeps what the caller asked. Wired once, with
/// [`crate::processes::spawn::set_spawn_env_hook`].
pub trait SpawnEnv: Send + Sync {
    fn env_for(&self, argv: &[String], cwd: Option<&Path>, env: Option<&HashMap<String, String>>) -> Option<HashMap<String, String>>;
}

/// `providers/session-pids.ts` and `lib/swap-freeze-hold.ts`.
pub trait AgentSessions: Send + Sync {
    fn cli_pid(&self, session_key: &str) -> Option<u32>;
    fn release_swap_freeze<'a>(&'a self, session_key: &'a str) -> BoxFuture<'a, ()>;
}

/// `lib/bounded-capture.ts`: stdout of `argv` (with `env` added), `None` when
/// it could not start, was killed by a signal or passed the deadline.
pub trait Capture: Send + Sync {
    fn capture<'a>(&'a self, argv: &'a [&'a str], timeout: Duration, env: &'a [(&'a str, &'a str)]) -> BoxFuture<'a, Option<String>>;
}

/// One row of `parseProcessTable` (`lib/agent-tool-children.ts`).
#[derive(Debug, Clone, PartialEq)]
pub struct PsRow {
    pub pid: u32,
    pub ppid: u32,
    pub pgid: u32,
    pub cpu_seconds: f64,
    pub command: String,
}

/// `lib/agent-tool-children.ts`.
pub trait ProcessTableParser: Send + Sync {
    fn parse_process_table(&self, text: &str) -> Vec<PsRow>;
}

/// `lib/low-priority.ts`.
pub trait Priority: Send + Sync {
    /// `AGENT_NICE`.
    fn agent_nice(&self) -> i64;
    fn lower_priority(&self, pid: u32);
}

/// `defaultRunner` of `lib/live-terminals.ts`.
pub trait Runner: Send + Sync {
    fn run<'a>(&'a self, command: &'a str, args: &'a [&'a str], timeout: Duration) -> BoxFuture<'a, Result<String, String>>;
}

/// `parseSwapUsedMB` / `parseSwapTotalMB` of `services/mem-signal.ts` (area
/// `nodes` of this crate).
pub trait SwapParser: Send + Sync {
    fn swap_used_mb(&self, sysctl: &str) -> Option<f64>;
    fn swap_total_mb(&self, sysctl: &str) -> Option<f64>;
}

pub struct OrphanScanInput {
    pub live_session_ids: Vec<String>,
    pub referenced_ids: HashSet<String>,
    pub attached_ids: HashSet<String>,
    pub sub_agent_ids: HashSet<String>,
}

#[derive(Debug, Clone, Default)]
pub struct OrphanScan {
    pub examined: usize,
    pub orphans: Vec<String>,
    /// Reason and count, in the order Bun's object holds them.
    pub spared_reasons: Vec<(String, u64)>,
}

#[derive(Debug, Clone, Default)]
pub struct ParkPlan {
    pub park: Vec<String>,
    pub remember: Vec<String>,
    /// `formatOrphanParkPlan(plan)`, `None` when there is nothing to say
    /// (nothing parked, nothing held, not blocked).
    pub line: Option<String>,
}

/// `lib/orphan-sessions.ts` (chat), `lib/orphan-park-policy.ts` (area `nodes`
/// of this crate) and the server's own session roster.
pub trait Census: Send + Sync {
    /// (id, attached, is sub agent) of the live sessions.
    fn sessions(&self) -> Vec<(String, bool, bool)>;
    fn ui_state_values(&self) -> Vec<String>;
    fn referenced_session_ids(&self, value: &str) -> HashSet<String>;
    fn scan(&self, input: OrphanScanInput) -> OrphanScan;
    fn plan_park(&self, now: &[String], before: &HashSet<String>, ui_state_rows: usize, enabled: bool) -> ParkPlan;
    fn park(&self, ids: &[String]);
    fn log(&self, line: &str);
}

/// What the chat route said to a wake.
pub struct ChatAnswer {
    pub status: u16,
    /// The `code` field of a JSON refusal.
    pub code: Option<String>,
    /// Resolves when the stream of the turn ends; `None` without a body.
    /// Dropping it cancels the read.
    pub ended: Option<BoxFuture<'static, ()>>,
}

/// The topic a wake goes to.
pub struct WakeTopic {
    pub session_key: String,
    pub archived: bool,
    pub provider: Option<String>,
}

/// The row of a cut wake, as `outageResendAttempt` reads it.
#[derive(Debug, Clone)]
pub struct CutWake {
    pub id: String,
    pub wake_id: String,
    pub blocks: serde_json::Value,
    /// `Date.parse` of the answer's timestamp; `None` is NaN.
    pub timestamp_ms: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct ResendChain {
    pub attempts: u64,
    pub message_id: String,
}

/// Everything `lib/process-exit-wake.ts` asks of the chat, the board and the
/// providers.
pub trait Wake: Send + Sync + 'static {
    fn topic(&self, topic_id: &str) -> Option<WakeTopic>;
    /// `defaultProvider?.()`.
    fn default_provider(&self) -> Option<String>;
    /// `wakeVerdict(...) === "adopt"` (`lib/wake-adoption.ts`), with the
    /// running task and stopped sub-agent questions it takes.
    fn adopts(&self, topic_id: &str, topic: &WakeTopic, started_at: Option<&str>) -> bool;
    fn is_busy(&self, session_key: &str) -> bool;
    /// Waits for a place under the machine ceiling on turns; true when it had to.
    fn wait_place<'a>(&'a self, _session_key: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(async { false })
    }
    /// `turnGateForTopic(db, automation("process-exit-wake"), id).allowed`.
    fn turn_allowed(&self, topic_id: &str) -> bool;
    fn provider_held(&self, provider: &str) -> bool;
    fn outage_resend_owed(&self, session_key: &str, topic_id: &str, archived: bool) -> bool;
    /// `decodeCol` of `shared/message-blob.ts` over the raw `blocks` column.
    fn decode_column(&self, raw: &topics_server_core::rusqlite::types::Value) -> Option<String>;
    fn outage_cut_unanswered(&self, blocks: Option<&serde_json::Value>) -> bool;
    fn is_chats_last_word(&self, db: &topics_server_core::rusqlite::Connection, session_key: &str, message_id: &str) -> bool;
    fn outage_resend_attempt(&self, session_key: &str, cut: &CutWake) -> Option<ResendChain>;
    /// `POST /api/chat` with this JSON body.
    fn post_chat<'a>(&'a self, body: serde_json::Value) -> BoxFuture<'a, Option<ChatAnswer>>;
    fn project_of_topic(&self, topic_id: &str) -> Option<String>;
    /// `holdUntilResumed(projectId, key, again)`.
    fn hold_until_resumed(&self, project_id: &str, key: &str, again: Box<dyn FnOnce() + Send>);
    fn log(&self, line: &str);
}
