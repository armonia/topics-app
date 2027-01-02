//! What the dispatcher needs from the outside world: `TaskService` (`svc`),
//! `DispatcherDeps`, and (in the `ports_<part>.rs` files) the functions of
//! modules owned by other slices. The dispatcher writes no table itself.
//!
//! Conventions: a method is async (boxed `Send` future) only where the TS
//! awaits. An optional dependency answers `None` when it is absent. Argument
//! objects travel as the JSON the TS builds (camelCase keys).

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use serde_json::Value;
use topics_server_core::js;

use crate::ports_remote::RemoteNodePorts;
use crate::types::{SessionUsage, TurnEndInfo};

pub type PortFuture<T> = Pin<Box<dyn Future<Output = T> + Send + 'static>>;

/// An exception thrown by a port.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PortError {
    /// `error.message`.
    pub message: String,
    /// `error.code`, when the thrown object has one.
    pub code: Option<String>,
    /// The class, when the dispatcher tells it apart (`WorktreeRefusalError`).
    pub name: Option<String>,
}

impl PortError {
    pub fn new(message: impl Into<String>) -> Self {
        PortError { message: message.into(), ..Default::default() }
    }
}

impl std::fmt::Display for PortError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for PortError {}

pub type PortResult<T> = Result<T, PortError>;

/// The part of `TaskService` the dispatcher calls. A `Task` is its JSON.
pub trait TaskStore: Send + Sync {
    /// `{ task, comments, children }` or `None`.
    fn get(&self, task_id: &str, project_id: Option<&str>) -> PortResult<Option<Value>>;
    /// The `task` of [`TaskStore::get`] alone. The thread of a card can be thousands of
    /// comments: who asks for its status does not read them.
    fn card(&self, task_id: &str) -> PortResult<Option<Value>> {
        Ok(self.get(task_id, None)?.and_then(|got| got.get("task").filter(|t| !t.is_null()).cloned()))
    }
    fn list(&self, input: Value) -> PortResult<Vec<Value>>;
    /// The atomic compare-and-set of `tasks.ts`: the claimed card, or `None`.
    fn claim(&self, args: Value) -> PortResult<Option<Value>>;
    fn release(&self, args: Value) -> PortResult<Value>;
    fn update(&self, args: Value) -> PortResult<Value>;
    fn add_comment(&self, args: Value) -> PortResult<Value>;
    /// The open cards of a board that wait for a pull request: `(task id, number)`.
    fn pr_waiters(&self, _project_id: &str) -> PortResult<Vec<(String, i64)>> {
        Ok(Vec::new())
    }
    /// Paints the chip of a queued card that waits; the card only when it changed.
    fn show_pr_wait(&self, _task_id: &str) -> PortResult<Option<Value>> {
        Ok(None)
    }
    /// `outcome`: `merged`, `closed` or `missing`.
    fn end_pr_wait(&self, _task_id: &str, _outcome: &str, _successor: Option<i64>) -> PortResult<Option<Value>> {
        Ok(None)
    }
    fn set_dispatch_state(&self, args: Value) -> PortResult<Value>;
    fn set_dispatch_weight(&self, args: Value) -> PortResult<Value>;
    fn set_model(&self, args: Value) -> PortResult<Value>;
    fn bind_topic(&self, args: Value) -> PortResult<Value>;
    fn bump_dispatch_attempt(&self, args: Value) -> PortResult<Option<Value>>;
    fn claim_interruption(&self, args: Value) -> PortResult<Option<Value>>;
    fn claim_nudge(&self, args: Value) -> PortResult<String>;
    fn defer_for_wait(&self, args: Value) -> PortResult<Value>;
    fn deliver_to_review_by_system(&self, args: Value) -> PortResult<Value>;
    fn note_stranded(&self, args: Value) -> PortResult<Option<Value>>;
    fn overflow_to_machine(&self, args: Value) -> PortResult<Option<Value>>;
    fn pending_reopen(&self, args: Value) -> PortResult<Option<Value>>;
    fn raise_agent_usage(&self, args: Value) -> PortResult<Value>;
    // The work clock of a card (`tasks/work-clock.ts`); `None` = nothing a board has to redraw.
    fn start_work(&self, task_id: &str, reason: Option<&str>) -> PortResult<Option<Value>>;
    fn book_work(&self, task_id: &str, went_on: bool) -> PortResult<Option<Value>>;
    fn hold_work(&self, task_id: &str, reason: &str) -> PortResult<Option<Value>>;
    fn stop_work(&self, task_id: &str, last_alive_at: Option<i64>) -> PortResult<Option<Value>>;
    /// `{ bookedMs, since, held }`, `None` when the clock is neither running nor held.
    fn work_clock_of(&self, task_id: &str) -> PortResult<Option<Value>>;
    /// Stops every clock of a card not in `running`; returns the cards it stopped.
    fn stop_forgotten_work(&self, running: &[String]) -> PortResult<Vec<Value>>;
    fn review_decision(&self, args: Value) -> PortResult<Value>;
    fn settle_landed(&self, args: Value) -> PortResult<Option<Value>>;
    /// Returns how many cards it marked.
    fn mark_interrupted(&self, args: Value) -> PortResult<u32>;

    fn agent_spend(&self) -> PortResult<Value>;
    /// `agentTokens24h()`: the tokens behind the last 24 hours of spend. 0 = no figure to say.
    fn agent_tokens_24h(&self) -> PortResult<f64> {
        Ok(0.0)
    }
    /// `quotaPointsPerUsd`: `None` = not measured, and the brake speaks in tokens.
    fn quota_points_per_usd(&self) -> Option<f64> {
        None
    }
    fn agent_spend_clears_at(&self, cap_cents: f64) -> PortResult<Option<i64>>;
    fn get_spend_caps(&self) -> PortResult<Value>;
    fn get_board_settings(&self, project_id: &str) -> PortResult<Value>;
    fn update_board_settings(&self, project_id: &str, patch: Value) -> PortResult<Value>;
    fn get_global_auto_dispatch(&self) -> PortResult<bool>;
    fn get_global_cap(&self) -> PortResult<Value>;

    fn boards_with_queued_todos(&self) -> PortResult<Vec<String>>;
    fn cards_by_ids(&self, ids: &[String]) -> PortResult<Vec<Value>>;
    fn queue_cards(&self, ids: &[String]) -> PortResult<Vec<Value>>;
    fn count_on_machine(&self, machine_id: &str) -> PortResult<u32>;
    fn count_running_on_machine(&self, machine_id: &str, except_task_id: Option<&str>) -> PortResult<u32>;
    fn resting_on_machine(&self, machine_id: &str) -> PortResult<Vec<String>>;
    fn framing_mark(&self, task_id: &str) -> PortResult<Option<Value>>;
    fn has_heavy_in_flight(&self) -> PortResult<bool>;
    fn is_dispatch_blocked(&self, task_id: &str) -> PortResult<bool>;
    /// A person took the card, or its work is a person's: no agent resumes it (`agentBarred`).
    fn agent_barred(&self, task_id: &str) -> PortResult<bool>;
    fn list_blocked_by(&self, task_id: &str) -> PortResult<Vec<Value>>;
    /// `scope`: `None` and `Some(None)` = every board (Bun reads a null project as no filter).
    fn live_agents(&self, scope: Option<Option<&str>>) -> PortResult<u32>;
    fn memory_waiter_ids(&self) -> PortResult<Vec<String>>;
    fn project_paused(&self, project_id: Option<&str>) -> PortResult<bool>;

    // The questions a card asks while it goes on (`services/card-questions.ts`).
    /// `{ text, commentIds, answers }`: the answers its agent has not received, as one message.
    fn owed_answers(&self, _task_id: &str) -> Option<Value> {
        None
    }
    /// These answers are with the agent. The card as it is after.
    fn answers_handed_over(&self, _task_id: &str, _answers: &[Value]) -> PortResult<Option<Value>> {
        Ok(None)
    }
    /// The questions of a card at work on a node. The card when something changed.
    fn mirror_questions(&self, _task_id: &str, _listed: &[Value]) -> PortResult<Option<Value>> {
        Ok(None)
    }

    // The node-run columns, read and written only by the remote lane.
    fn node_run_of(&self, _task_id: &str) -> Option<String> {
        None
    }
    fn set_node_run(&self, _task_id: &str, _run_id: Option<&str>, _briefed_at: Option<&str>) -> PortResult<()> {
        Ok(())
    }
    fn node_run_briefed_at(&self, _task_id: &str) -> Option<String> {
        None
    }
    fn node_run_is_open(&self, _task_id: &str) -> bool {
        false
    }
    fn close_node_run(&self, _task_id: &str) -> PortResult<()> {
        Ok(())
    }
    fn is_archived(&self, _task_id: &str) -> bool {
        false
    }
    fn remember_attempt_branch(&self, _task_id: &str, _branch: &str) -> PortResult<()> {
        Ok(())
    }
    fn set_delivery_branch(&self, _task_id: &str, _branch: &str) -> PortResult<()> {
        Ok(())
    }
    fn record_delivery(&self, _args: Value) -> PortResult<()> {
        Ok(())
    }
    fn retired_node_runs(&self) -> PortResult<Vec<Value>> {
        Ok(Vec::new())
    }

    /// Mends the broken links of the dependency chain: `{ enterTodo, changed }`.
    fn chain_heal(&self, _busy: &dyn Fn(&str) -> bool) -> PortResult<Value> {
        Ok(Value::Null)
    }
    fn sweep_machine_waited_out(&self, eligible: &dyn Fn(&str) -> bool) -> PortResult<Vec<Value>>;
    fn sweep_parked_children(&self, by: Option<&str>, eligible: &dyn Fn(&str) -> bool) -> PortResult<Vec<Value>>;
    fn sweep_unowned_backlog(&self) -> PortResult<Vec<Value>>;
    fn sweep_unresolved_project_parked(&self, resolvable: &dyn Fn(&str) -> bool) -> PortResult<Vec<Value>>;
    fn sweep_waited_out(&self, eligible: &dyn Fn(&str) -> bool, busy: &dyn Fn(&str) -> bool) -> PortResult<Vec<Value>>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedProject {
    pub path: String,
    /// The ProjectStore id worktrees need.
    pub project_store_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreatedTopic {
    pub topic_id: String,
    pub session_key: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveWorktree {
    /// `None`: git could not tell.
    pub dirty: Option<bool>,
    pub branch: Option<String>,
}

/// What the door of review says of a planted branch that has something to say.
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
#[serde(untagged)]
pub enum WorkRefAnswer {
    /// The message for the agent.
    Refused(String),
    /// The board declared the requirement itself: the delivery goes on from this commit.
    Declared { tip: String },
}

/// `DispatcherDeps`. The remote lane's own needs are declared by its host trait.
pub trait HostPorts: Send + Sync {
    fn log(&self, message: &str, error: Option<&str>);
    fn broadcast(&self, frame: Value);
    /// `deps.now ?? Date.now`.
    fn now_ms(&self) -> i64 {
        js::now_ms()
    }
    fn is_active(&self) -> bool {
        true
    }
    /// `TOPICS_QUIET=1` (`lib/quiet-mode.ts`): the copy works no card at all.
    fn is_quiet(&self) -> bool {
        false
    }
    fn grace_ms(&self) -> u64 {
        6000
    }
    fn retry_backoff_ms(&self) -> Option<u64> {
        None
    }
    fn liveness_grace_ms(&self) -> i64 {
        60_000
    }
    fn usage_tick_ms(&self) -> u64 {
        4000
    }

    fn resolve_project(&self, project_id: &str) -> Option<ResolvedProject>;
    /// The pull request of the repository checked out at `project_path`: its snapshot, `Null`
    /// when there is no such number, `None` when the origin is not on GitHub.
    fn read_card_pr(&self, _project_path: &str, _pr: i64) -> Option<PortFuture<PortResult<Option<Value>>>> {
        None
    }
    fn create_topic(&self, opts: Value) -> PortResult<CreatedTopic>;
    fn run_turn(&self, session_key: &str, content: &str, opts: Value) -> PortFuture<PortResult<Option<TurnEndInfo>>>;

    fn record_activity(&self, _entry: Value) {}
    fn stop_card_processes(&self, _card_id: &str) -> Option<PortFuture<PortResult<()>>> {
        None
    }
    /// The machine-wide ceiling on turns: a resume nobody asked for takes a place
    /// here, or is held with the sentence returned.
    fn machine_turns_hold(&self, _session_key: &str) -> Option<String> {
        None
    }
    /// The sentence that holds the whole queue while the computer is too hot.
    fn machine_hot(&self) -> Option<String> {
        None
    }
    /// The next turn of this session starts whatever the machine ceiling says.
    fn release_place(&self, _session_key: &str) {}
    /// The sentence that holds the whole queue while the machine is full.
    fn machine_turns_full(&self) -> Option<String> {
        None
    }
    fn catch_all_project_path(&self) -> Option<String> {
        None
    }
    fn catch_all_task_dir(&self, _task_id: &str) -> Option<PortResult<String>> {
        None
    }
    fn agent_workspace(&self, _agent_id: &str) -> Option<String> {
        None
    }

    // Worktrees.
    fn create_worktree(&self, _project_store_id: &str, _opts: Value) -> Option<PortFuture<PortResult<String>>> {
        None
    }
    /// `deps.createWorktree` is there.
    fn has_worktrees(&self) -> bool {
        false
    }
    fn delete_worktree(&self, _worktree_id: &str) -> Option<PortFuture<PortResult<()>>> {
        None
    }
    fn worktree_has_work(&self, _worktree_id: &str) -> Option<PortFuture<PortResult<bool>>> {
        None
    }
    fn worktree_branch(&self, _worktree_id: &str) -> Option<String> {
        None
    }
    fn worktree_setup_result(&self, _worktree_id: &str) -> Option<Value> {
        None
    }
    fn revive_worktree(&self, _project_store_id: &str, _branch: &str, _base_branch: &str) -> Option<PortFuture<PortResult<Value>>> {
        None
    }
    fn live_worktree(&self, _task_id: &str) -> Option<PortFuture<PortResult<Option<LiveWorktree>>>> {
        None
    }
    fn uncommitted_in_worktree(&self, _task_id: &str) -> Option<PortFuture<PortResult<Option<Vec<String>>>>> {
        None
    }
    fn slim_worktree(&self, _task_id: &str) -> Option<PortFuture<PortResult<()>>> {
        None
    }

    // Delivery.
    fn capture_delivery(&self, _task_id: &str) -> Option<PortFuture<PortResult<bool>>> {
        None
    }
    fn prepare_preview(&self, _task_id: &str) -> Option<PortFuture<PortResult<()>>> {
        None
    }
    fn teardown_preview(&self, _task_id: &str) -> Option<PortFuture<PortResult<()>>> {
        None
    }
    fn delivery_landed(&self, _repo_path: &str, _commit: &str, _branch: Option<&str>) -> Option<PortFuture<PortResult<Option<bool>>>> {
        None
    }
    fn repo_path_of_task(&self, _task_id: &str) -> Option<String> {
        None
    }
    fn main_is_red(&self, _repo_path: &str) -> Option<PortFuture<PortResult<bool>>> {
        None
    }

    // Machine readings.
    /// The floor verdict for a `MemoryFloorHold`, `None` when the machine holds another agent.
    fn resource_block(&self, _hold: Value) -> Option<Value> {
        None
    }
    fn held_memory(&self) -> Option<Value> {
        None
    }
    fn memory_reading(&self) -> Option<Value> {
        None
    }
    fn memory_history(&self) -> Option<Value> {
        None
    }
    fn memory_consumers(&self) -> Option<Value> {
        None
    }
    fn live_local_subagents(&self) -> Option<u32> {
        None
    }
    fn recent_subagents(&self) -> Option<u32> {
        None
    }
    fn is_cli_runtime(&self) -> bool {
        false
    }
    fn budget_sample(&self) -> Option<Value> {
        None
    }
    fn agent_cost_samples(&self) -> Option<Vec<f64>> {
        None
    }
    fn agent_mem_samples(&self) -> Option<Vec<f64>> {
        None
    }
    fn card_check_peak_gb(&self, _task_id: &str) -> Option<f64> {
        None
    }
    fn card_live_tree_gb(&self, _task_id: &str) -> Option<f64> {
        None
    }
    fn card_live_gb(&self, _task_id: &str) -> Option<Value> {
        None
    }
    fn card_last_peak_gb(&self, _task_id: &str, _min_readings: Option<u32>) -> Option<f64> {
        None
    }
    fn card_check_burst_gb(&self, _task_id: &str) -> Option<f64> {
        None
    }
    fn card_observed_peak_gb(&self, _task_id: &str) -> Option<f64> {
        None
    }
    fn measured_card_peaks_gb(&self) -> Option<Vec<f64>> {
        None
    }
    /// `{ load1, cores, reason? }`.
    fn capacity(&self) -> Option<Value> {
        None
    }
    /// `{ coreUnits, cores }`.
    fn own_load(&self) -> Option<Value> {
        None
    }
    fn human_sessions_live(&self) -> Option<u32> {
        None
    }
    fn recommended_cap(&self) -> Option<f64> {
        None
    }
    fn checks_running(&self) -> Option<PortResult<u32>> {
        None
    }
    /// A delivery of this card is being gated with no turn open: not a missed one.
    fn delivery_in_flight(&self, _task_id: &str) -> bool {
        false
    }
    fn checks_off_lane(&self, _task_id: &str) -> bool {
        false
    }

    // Models and providers.
    fn pick_auto_model(&self, _task: &Value, _selection: Option<&str>, _options: Value) -> Option<PortFuture<PortResult<Value>>> {
        None
    }
    fn automatic_model_available(&self) -> Option<bool> {
        None
    }
    fn resolve_task_provider(&self, _model: Option<&str>, _topics_routing: Option<bool>) -> Option<PortResult<String>> {
        None
    }
    fn pinned_model_missing(&self, _provider: &str, _model: &str) -> Option<bool> {
        None
    }
    fn engine_model_is_free(&self, _engine: &str) -> Option<bool> {
        None
    }
    fn topic_model_selection(&self, _topic_id: &str) -> Option<Value> {
        None
    }
    fn set_topic_routing(&self, _topic_id: &str, _topics_routing: bool) {}
    fn is_client_card(&self, _task: &Value) -> Option<bool> {
        None
    }
    fn fallback_order(&self, _task: &Value) -> Option<Vec<String>> {
        None
    }

    // Sessions and turns.
    fn has_live_session(&self, _session_key: &str) -> Option<PortFuture<PortResult<bool>>> {
        None
    }
    fn has_open_question(&self, _session_key: &str) -> bool {
        false
    }
    fn reattach(&self, _session_key: &str, _opts: Value) -> Option<PortFuture<PortResult<Option<TurnEndInfo>>>> {
        None
    }
    /// Outer `None`: no probe wired (the net is off). Inner `None`: the host cannot tell.
    fn is_turn_alive(&self, _session_key: &str) -> Option<Option<bool>> {
        None
    }
    fn get_session_usage(&self, _session_key: &str) -> Option<PortResult<SessionUsage>> {
        None
    }
    fn session_activity(&self, _session_key: &str) -> Option<Value> {
        None
    }
    /// What the agent of this session was handed of its card lately. Empty: nothing counts as read.
    fn get_task_reads(&self, _session_key: &str) -> Vec<String> {
        Vec::new()
    }
    /// `(text, message id)`.
    fn get_last_agent_text(&self, _session_key: &str) -> Option<(String, String)> {
        None
    }
    fn topic_exists(&self, _topic_id: &str) -> Option<bool> {
        None
    }
    fn topic_present(&self, _topic_id: &str) -> Option<bool> {
        None
    }
    fn archive_topic(&self, _topic_id: &str) -> PortResult<()> {
        Ok(())
    }
    fn awaits_command_wake(&self, _session_key: &str) -> bool {
        false
    }
    fn awaits_subagent_wake(&self, _session_key: &str) -> bool {
        false
    }
    fn is_session_busy(&self, _session_key: &str) -> bool {
        false
    }
    fn live_client_turn(&self) -> bool {
        false
    }
    fn is_client_project(&self, _project_id: &str) -> bool {
        false
    }
    fn last_session_row_at(&self, _session_key: &str) -> Option<i64> {
        None
    }
    /// Claude sessions running outside Topics at or under `path`.
    fn external_sessions_at(&self, _path: &str) -> Option<Vec<Value>> {
        None
    }

    // Attempts, per-worktree facts (the attempt store itself: `ports_fanout`).
    fn attempt_stats(&self, _worktree_id: &str) -> Option<PortFuture<PortResult<Option<Value>>>> {
        None
    }

    // Overflow and machines.
    fn overflow_machines(&self) -> Option<PortResult<Vec<Value>>> {
        None
    }
    fn local_capabilities(&self) -> Option<Value> {
        None
    }
    fn mac_bridge_covers(&self, _task: &Value, _roots: &[String]) -> Option<bool> {
        None
    }
    fn classify_local_files(&self, _text: &str, _description: Option<&str>) -> Option<PortFuture<PortResult<Option<bool>>>> {
        None
    }
    fn cloud_credit(&self) -> Option<bool> {
        None
    }
    fn cloud_paced(&self, _task: &Value) -> Option<bool> {
        None
    }
    fn cloud_pace_reason(&self, _task: &Value) -> Option<String> {
        None
    }
    fn cloud_quota(&self) -> Option<Value> {
        None
    }
    fn github_origin_of(&self, _project_id: &str) -> Option<PortFuture<PortResult<bool>>> {
        None
    }
    fn cloud_refuses_project(&self, _project_id: &str) -> Option<Value> {
        None
    }

    // Delegated runs.
    fn delegated_policy_for_task(&self, _task_id: &str) -> Option<Value> {
        None
    }
    fn is_delegated_task(&self, _task_id: &str) -> Option<PortResult<bool>> {
        None
    }
    /// `None`: not wired. The value is the boolean or the deadline the TS returns.
    fn record_delegated_phase(&self, _input: Value) -> Option<PortResult<Value>> {
        None
    }
    fn abort_turn(&self, _session_key: &str, _cause: Value) -> Option<PortFuture<PortResult<()>>> {
        None
    }

    // The remote lane (`deps.node` and the delivery of a node run).
    /// Without the remote lane: the card belongs to another computer, so it is
    /// neither recovered nor resumed here, where it would start a second time.
    fn runs_on_another_computer(&self, _card: &crate::api::Task) -> bool {
        false
    }
    /// `None`: no card can run anywhere but here.
    fn node_ports(&self) -> Option<Arc<dyn RemoteNodePorts>> {
        None
    }
    fn has_media_save(&self) -> bool {
        false
    }
    fn save_node_media(&self, _task_id: &str, _comment_id: &str, _node_path: &str, _bytes: &[u8]) -> Option<String> {
        None
    }
    fn has_work_ref_check(&self) -> bool {
        false
    }
    fn work_ref_before_review(&self, _task_id: &str, _branch: &str) -> Option<PortFuture<PortResult<Option<WorkRefAnswer>>>> {
        None
    }
    fn measure_delivery(&self, _task_id: &str) -> Option<PortFuture<PortResult<()>>> {
        None
    }
    /// The new branch tip, or `None` when nothing was added.
    fn prove_delivery(&self, _task_id: &str, _branch: &str) -> Option<PortFuture<PortResult<Option<String>>>> {
        None
    }
    fn has_publish_delivery(&self) -> bool {
        false
    }
    fn publish_delivery(&self, _task_id: &str) -> Option<PortFuture<PortResult<Option<String>>>> {
        None
    }
    fn has_measure_red(&self) -> bool {
        false
    }
    fn measure_ceiling_ms(&self) -> Option<i64> {
        None
    }
    /// `null` green, a string the red, `false` not measured. `on_slot` starts the ceiling.
    fn measure_delivery_red(&self, _task_id: &str, _wait_ceiling_ms: i64, _on_slot: Box<dyn FnOnce() + Send>) -> PortFuture<PortResult<Value>> {
        Box::pin(async { Ok(Value::Null) })
    }
    fn has_delivery_landed(&self) -> bool {
        false
    }
    /// `pendingQuestionComment(comments)` found one.
    fn has_pending_question(&self, _comments: &[Value]) -> bool {
        false
    }
    fn reopened_by_main_red(&self, _comments: &[Value]) -> bool {
        false
    }
    fn names_mac_only_paths(&self, _text: Option<&str>, _description: Option<&str>) -> bool {
        false
    }
    fn lacks_capabilities(&self, _capabilities: &Value, _reported: &[String]) -> bool {
        false
    }
}

/// Everything the engine is built on.
pub trait Ports:
    TaskStore
    + HostPorts
    + crate::ports_admission::AdmissionPorts
    + crate::ports_claim::ClaimPorts
    + crate::ports_core::CorePorts
    + crate::ports_events::EventsPorts
    + crate::ports_fallback::FallbackPorts
    + crate::ports_fanout::FanoutPorts
    + crate::ports_kickoff::KickoffPorts
    + crate::ports_launch::LaunchPorts
    + crate::ports_overflow::OverflowPorts
    + crate::ports_queue::QueuePorts
    + crate::ports_reconcile::ReconcilePorts
    + crate::ports_resume::ResumePorts
    + crate::ports_tick::TickPorts
    + crate::ports_turn_end::TurnEndPorts
    + crate::ports_usage::UsagePorts
    + crate::ports_helpers::SupportHost
    + crate::ports_helpers::FreeRules
    + crate::ports_helpers::Pricing
    + crate::ports_helpers::ResumeGit
    + 'static
{
}

impl<T> Ports for T where
    T: TaskStore
        + HostPorts
        + crate::ports_admission::AdmissionPorts
        + crate::ports_claim::ClaimPorts
        + crate::ports_core::CorePorts
        + crate::ports_events::EventsPorts
        + crate::ports_fallback::FallbackPorts
        + crate::ports_fanout::FanoutPorts
        + crate::ports_kickoff::KickoffPorts
        + crate::ports_launch::LaunchPorts
        + crate::ports_overflow::OverflowPorts
        + crate::ports_queue::QueuePorts
        + crate::ports_reconcile::ReconcilePorts
        + crate::ports_resume::ResumePorts
        + crate::ports_tick::TickPorts
        + crate::ports_turn_end::TurnEndPorts
        + crate::ports_usage::UsagePorts
        + crate::ports_helpers::SupportHost
        + crate::ports_helpers::FreeRules
        + crate::ports_helpers::Pricing
        + crate::ports_helpers::ResumeGit
        + 'static
{
}
