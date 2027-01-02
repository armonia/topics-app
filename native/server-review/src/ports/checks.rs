//! Ports of the `checks` group: what it uses of files other cards own. Each trait
//! names the Bun file behind it. [`ChecksHost`] is all of them together.

use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::checks::cancel::Cancel;
use crate::checks::brakes::Release;

pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

// ---- shared/board-contract.ts: the shapes on the wire ----

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewCheck {
    pub name: String,
    pub cmd: String,
}

/// The outcome of one declared command. Keys leave in the order Bun writes them.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckRun {
    pub name: String,
    pub cmd: String,
    pub ok: bool,
    pub code: Option<i64>,
    pub ms: i64,
    #[serde(default)]
    pub timed_out: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub not_measured: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queued_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slowdown: Option<f64>,
    #[serde(default)]
    pub tail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spawn_error: Option<String>,
    /// `local` or `remote`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ran_on: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skipped: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deferred_to_queue: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ci_run_red: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ci_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transient: Option<bool>,
}

/// Constants and predicates of `shared/board-contract.ts`, `ci-evidence.ts`,
/// `rework-notes.ts` and `shared/person-copy.ts`.
pub trait CheckWords {
    /// `MAX_CHECKS`.
    fn max_checks(&self) -> usize;
    /// `NOT_MEASURED_EXIT`.
    fn not_measured_exit(&self) -> i64;
    fn is_ci_evidence(&self, cmd: &str) -> bool;
    /// `GATES_CI_CHECK.cmd`.
    fn gates_ci_cmd(&self) -> String;
    /// `UNIT_CI_CHECK.cmd`.
    fn unit_ci_cmd(&self) -> String;
    /// `Object.values(GATES_STEPS)`.
    fn gates_steps(&self) -> Vec<String>;
    /// `DELIVERY_STOPPED_NOTE`.
    fn delivery_stopped_note(&self) -> String;
    /// `checksSummaryGreen`, with (name, why) of each skipped row.
    fn checks_summary_green(&self, skipped: &[(String, String)]) -> String;
    /// `staleChecksNote`.
    fn stale_checks_note(&self, measured: bool) -> String;
}

// ---- server/services/budget-governor.ts ----

type Callback = Box<dyn Fn() + Send + Sync>;

/// A running check command the governor may freeze.
#[derive(Default)]
pub struct FreezableRun {
    pub id: String,
    pub pid: u32,
    pub name: String,
    pub task_id: Option<String>,
    pub started_at: i64,
    pub round_started_at: Option<i64>,
    pub commit: Option<String>,
    /// Behind the methods below.
    pub live: RunLive,
}

#[derive(Default)]
pub struct RunLive {
    tree_kb: Mutex<Option<f64>>,
    queued: AtomicBool,
    on_freeze: Option<Callback>,
    on_thaw: Option<Callback>,
}

impl FreezableRun {
    pub fn with_callbacks(mut self, on_freeze: impl Fn() + Send + Sync + 'static, on_thaw: impl Fn() + Send + Sync + 'static) -> Self {
        self.live.on_freeze = Some(Box::new(on_freeze));
        self.live.on_thaw = Some(Box::new(on_thaw));
        self
    }
    /// The memory of the tree at the latest sample.
    pub fn tree_kb(&self) -> Option<f64> {
        *lock(&self.live.tree_kb)
    }
    pub fn set_tree_kb(&self, kb: f64) {
        *lock(&self.live.tree_kb) = Some(kb);
    }
    /// Waiting for a gate slot: nothing to freeze.
    pub fn queued(&self) -> bool {
        self.live.queued.load(Ordering::SeqCst)
    }
    pub fn set_queued(&self, queued: bool) {
        self.live.queued.store(queued, Ordering::SeqCst);
    }
    /// The governor stopped the tree: its deadline stops too.
    pub fn frozen(&self) {
        if let Some(f) = &self.live.on_freeze {
            f();
        }
    }
    pub fn thawed(&self) {
        if let Some(f) = &self.live.on_thaw {
            f();
        }
    }
}

pub trait RunRegistry {
    fn register_run(&self, run: Arc<FreezableRun>);
    fn unregister_run(&self, id: &str);
    /// `freezableRuns`, in the order they were registered.
    fn freezable_runs(&self) -> Vec<Arc<FreezableRun>>;
}

// ---- process-tree.ts, low-priority.ts, pinned-bun-path.ts, card-memory-peaks.ts, scripts/gate-slot.ts ----

pub trait Processes {
    /// `killProcessTree(pid, undefined, { group: true })`: resolves once the SIGTERMs are sent.
    fn kill_tree_and_group(&self, pid: u32) -> BoxFuture<()>;
    /// `lowPriorityArgv`.
    fn low_priority_argv(&self, argv: Vec<String>) -> Vec<String>;
    /// `pinnedBunPath`: the PATH to use, and a line to log.
    fn pinned_bun_path(&self, cwd: &Path, base_path: Option<&str>) -> (Option<String>, Option<String>);
    /// `slotCount({})`.
    fn gate_slots(&self) -> i64;
    /// `psStates([pid])`: the state letters of `ps`. Blocks.
    fn process_state(&self, pid: i64) -> Option<String>;
    /// `treeFootprintKB`.
    fn tree_footprint_kb(&self, pid: u32) -> BoxFuture<Option<f64>>;
    /// `recordCardLiveTree`, in MB; `None` when the round is over.
    fn record_card_live_tree(&self, task_id: &str, mb: Option<f64>);
    /// `recordCardMemPeak`.
    fn record_card_mem_peak(&self, task_id: &str, gb: f64);
}

// ---- shared/slot-acquired.ts, shared/gate-slowdown.ts, shared/test-time-slack.ts ----

/// Offsets are in bytes of the text handed over.
pub trait SlotLines {
    fn parse_slot_acquired(&self, text: &str) -> Option<i64>;
    /// The run token and where its line ends.
    fn parse_slot_run(&self, text: &str) -> Option<(String, usize)>;
    fn has_slot_waiting(&self, text: &str) -> bool;
    /// End of the line, pid of `slot.ts`, group of the stopped command.
    fn find_slot_queued_again(&self, text: &str, run: &str) -> Option<(usize, i64, i64)>;
    fn find_slot_reacquired(&self, text: &str, run: &str) -> Option<usize>;
    fn parse_gate_slowdown(&self, text: &str) -> Option<f64>;
    fn time_slack(&self, load: f64, cores: usize, forced: Option<&str>) -> f64;
    fn time_slack_note(&self, slack: f64, load: f64, cores: usize) -> String;
}

/// `TIME_SLACK_ENV`.
pub const TIME_SLACK_ENV: &str = "TOPICS_TEST_TIME_SLACK";

// ---- server/lib/remote-check.ts ----

/// Waits for this machine's memory before a command that fell back to it.
pub type LocalGate = Arc<dyn Fn(String) -> BoxFuture<Release> + Send + Sync>;

#[derive(Clone)]
pub struct ExecOpts {
    pub cwd: std::path::PathBuf,
    pub timeout_ms: i64,
    pub signal: Option<Cancel>,
    pub env: Vec<(String, String)>,
    pub task_id: Option<String>,
    pub round_started_at: Option<i64>,
    pub commit: Option<String>,
    pub tree_sample_ms: Option<u64>,
    pub on_tree_kb: Option<Arc<dyn Fn(f64) + Send + Sync>>,
    pub local_gate: Option<LocalGate>,
    /// What the command is doing, each time it changes: `running`, `queued` behind other gates, `frozen` under load.
    pub on_state: Option<Arc<dyn Fn(&'static str) + Send + Sync>>,
}

pub type Exec = Arc<dyn Fn(ReviewCheck, ExecOpts) -> BoxFuture<CheckRun> + Send + Sync>;

pub trait RemoteChecks {
    /// `runsRemotely` with the queue template of the environment.
    fn runs_remotely(&self, cmd: &str) -> bool;
    /// `withRemoteFallback` with the templates of the environment; `inner` itself without one.
    fn with_remote_fallback(&self, inner: Exec) -> Exec;
}

// ---- server/services/mem-signal.ts ----

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeldMemory {
    pub measurable: bool,
    #[serde(rename = "latestGB")]
    pub latest_gb: Option<f64>,
    #[serde(rename = "heldGB")]
    pub held_gb: Option<f64>,
    pub covered_ms: f64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwapVerdict {
    pub sustained: bool,
    pub pages_read_back_per_s: Option<f64>,
    #[serde(rename = "debtGBPerMin")]
    pub debt_gb_per_min: Option<f64>,
    pub swap_pct: Option<f64>,
    pub covered_ms: f64,
}

pub trait SwapWords {
    /// `swapSigns`.
    fn swap_signs(&self, verdict: &SwapVerdict) -> String;
    /// `swapReasonIt`.
    fn swap_reason(&self, verdict: &SwapVerdict) -> String;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogLevel {
    Log,
    Warn,
    Error,
}

pub trait ServerLog {
    fn log(&self, level: LogLevel, line: &str);
}

/// Everything a check round and its brakes reach outside this group.
pub trait ChecksHost: CheckWords + RunRegistry + Processes + SlotLines + RemoteChecks + SwapWords + ServerLog + Send + Sync {}
impl<T: CheckWords + RunRegistry + Processes + SlotLines + RemoteChecks + SwapWords + ServerLog + Send + Sync> ChecksHost for T {}

// ---- tasks.ts, seen by the lights sweep, the stale note and the bounce cap ----

pub trait ChecksLights {
    /// `clearStaleChecksRuns`: switches off only the lights `is_live` rejects.
    fn clear_stale(&self, is_live: &dyn Fn(&str) -> bool) -> Result<Vec<String>, String>;
    /// Sends the card to the boards that have it open.
    fn announce(&self, task_id: &str);
    /// `settleDelivery`: asks again for the delivery this process still holds.
    fn resume(&self, task_id: &str);
    fn warn(&self, line: &str);
}

pub trait BounceDesk {
    /// `recordedActor` of `shared/comment-author.ts`.
    fn recorded_actor(&self, actor: &str, by: Option<&str>) -> String;
    /// `readWorkflowRules(...).reviewerCovers`.
    fn reviewer_covers(&self, project_id: &str) -> Result<Vec<String>, String>;
    /// `resolveOwnerNames()[0]`, or the fallback literal of `review-bounce.ts`
    /// (a person's name, so it stays out of this repository's new code).
    fn owner_name(&self) -> String;
    /// `addComment` signed `system`, kind `service`. A failure is ignored.
    fn add_service_comment(&self, task_id: &str, content: &str) -> Result<(), String>;
    /// `setLandIntent({ taskId, who: null })`.
    fn clear_land_intent(&self, task_id: &str) -> Result<(), String>;
    /// The one count of the card reconciler (`bounce-rounds.ts`), which takes this
    /// send-back; `None` where the reconciler does not act and the cap of three applies.
    fn count_round(&self, _task_id: &str, _project_id: &str, _signer: &str, _reason: Option<&str>) -> Result<Option<CountedRound>, String> {
        Ok(None)
    }
    /// A person decided on the card: that count starts again.
    fn restart_rounds(&self, _task_id: &str, _project_id: &str) -> Result<(), String> {
        Ok(())
    }
}

/// What the single count says of a send-back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CountedRound {
    Send,
    Stop { rounds: usize, why: String },
}

// ---- tasks-land.ts and tasks-ci-phase.ts, seen by the review sweep ----

/// What the sweep reads of a card.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SweepTask {
    pub id: String,
    pub project_id: String,
    pub delivery_commit: Option<String>,
    pub delivery_branch: Option<String>,
    pub human_ask: Option<String>,
    pub checks_state: Option<String>,
    pub checks_commit: Option<String>,
    pub created_at: String,
    pub land_intent: Option<String>,
    pub claude_task_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemeasureRecord {
    pub commit: String,
    pub at: i64,
    pub tries: i64,
}

pub trait ReviewDesk: Send + Sync {
    /// `runChecksGate(task, project, 60_000, undefined, first)`; `ChecksLeg::Nothing` is Bun's `null`.
    fn run_checks_gate(&self, task_id: &str, project_id: &str, leg_ms: i64, first: bool) -> BoxFuture<Result<crate::checks::gate::ChecksLeg, String>>;
    fn capture_delivery(&self, task_id: &str) -> BoxFuture<Result<(), String>>;
    fn node_measure(&self, task_id: &str) -> BoxFuture<Result<(), String>>;
    fn bounce_red(&self, project_id: &str, task_id: &str) -> BoxFuture<Result<bool, String>>;
    fn after_delivery(&self, project_id: &str, task_id: &str) -> BoxFuture<Result<(), String>>;
    /// `None` when no reader of pull requests is configured or it failed.
    fn review_pr_mergeable(&self, task_id: &str, branch: &str) -> BoxFuture<Option<String>>;
    /// Does the board declare at least one check? False when its settings cannot be read.
    fn declares_bar(&self, project_id: &str) -> bool;
    /// The conflict of this card is a person's to resolve (`conflict = person`);
    /// with a decided land, also a card a person holds (`svc.agentBarred`).
    fn conflict_for_person(&self, _task_id: &str, _decided_land: bool) -> bool {
        false
    }
    /// `returnConflict`: the conflict step takes the card. `true` = something was done.
    fn return_conflict(&self, project_id: &str, task_id: &str) -> BoxFuture<Result<bool, String>>;
    /// `onConflictForPerson`: the card says, once per commit, that the conflict is theirs.
    fn leave_conflict_to_person(&self, _project_id: &str, _task_id: &str, _commit: Option<&str>) {}
    /// Nobody automatic resolves this conflict: the decided land is dropped with
    /// the reason, or it is queued again for ever.
    fn drop_land_for_conflict(&self, _project_id: &str, _task_id: &str) {}
    /// False when there is no reader or it failed.
    fn github_ci_green(&self, task: &SweepTask) -> BoxFuture<bool>;
    /// `svc.update` of `humanAsk` (actor human, by system) and its broadcast.
    fn ask_person(&self, task_id: &str, project_id: &str, question: &str) -> Result<(), String>;
    /// `svc.addComment` of a `service` note by `system`, written `once`.
    fn add_note(&self, task_id: &str, content: &str) -> Result<(), String>;
    /// `svc.get(id)?.task`.
    fn task(&self, task_id: &str) -> Option<SweepTask>;
    /// `task:updated` with the card as it is now.
    fn broadcast_updated(&self, project_id: &str, task_id: &str);
    /// `noOutcomeMessage` of `red-bounce.ts`.
    fn no_outcome_message(&self, commit: &str, tries: i64) -> String;
    /// `sqliteRetryCeilingStore` on [`crate::checks::sweep::REMEASURE_COLUMNS`]: its table has another writer.
    fn remeasure(&self, task_id: &str) -> Result<Option<RemeasureRecord>, String>;
    fn set_remeasure(&self, task_id: &str, record: &RemeasureRecord) -> Result<(), String>;
    fn warn(&self, line: &str);
}

/// `toolCallResultText` of `shared/lean-tool-call.ts`.
pub type ToolCallText<'a> = &'a dyn Fn(&Value) -> Option<String>;
