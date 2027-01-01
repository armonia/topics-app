//! What the rest of the server may call. A card ([`Task`]) belongs to the
//! `tasks` slice and crosses this boundary as the JSON Bun itself writes.

use serde::Serialize;
use serde_json::Value;

/// A board card as `TaskService` returns it.
pub type Task = Value;

/// Session keys and topic ids of the mirror cards a node works for another server.
pub const MIRROR_KEY_PREFIX: &str = "node-run:";

/// A launch in flight: the card and the session it streams on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub task_id: String,
    /// Empty while the setup has not created the session yet.
    pub session_key: String,
}

/// How often and for how long the resource floor held the queue (this process only).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdmissionHolds {
    pub episodes: u64,
    pub held_ms: i64,
    pub holding: bool,
    pub last_seen_at: String,
    pub since: String,
}

/// The night mode of one board, computed by the same gate the tick asks.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NightStatus {
    pub enabled: bool,
    pub until: Option<String>,
    pub started_at: Option<String>,
    /// `off`, `dispatch`, `wait` or `expire`.
    pub action: String,
    pub reason: Option<String>,
    pub load1: f64,
    pub cores: u32,
    pub busy_sessions: u32,
    pub ends_in_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StartAnyway {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

/// What `defer_wait` parks a card on.
#[derive(Debug, Clone, Default)]
pub struct Wait {
    pub reason: String,
    pub minutes: Option<f64>,
    /// `true`: a wait no agent declared (a silent node).
    pub by_machine: bool,
    /// Mail wait: `(until, wait_id)`.
    pub mail: Option<(String, String)>,
    pub until_task_id: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct Resume {
    pub comment_ids: Vec<String>,
    /// A person wrote the message: a paused project never holds it.
    pub from_person: bool,
}

/// The public surface of `TaskDispatcher` (`task-dispatcher-types.ts`).
/// Values whose shape is owned by another slice travel as JSON.
pub trait Dispatch: Send + Sync {
    fn task_for_session(&self, session_key: &str) -> Option<String>;
    fn sessions_in_flight(&self) -> Vec<String>;
    fn tick(&self, project_id: &str) -> impl std::future::Future<Output = ()> + Send;
    fn on_enter_todo(&self, project_id: &str, task_id: &str);
    fn on_leave_todo(&self, task_id: &str);
    /// The card after it went back to `todo` with its `waiting` chip.
    fn defer_wait(&self, task_id: &str, wait: Wait) -> Result<Task, String>;
    fn admission_holds(&self) -> AdmissionHolds;
    fn night_status(&self, project_id: &str) -> NightStatus;
    fn on_blocker_done(&self, task_id: &str);
    /// A card an agent's PATCH moved to review.
    fn on_enter_review(&self, task_id: &str);
    fn resume(&self, task_id: &str, message: &str, options: Resume) -> impl std::future::Future<Output = ()> + Send;
    /// Hands the card's agent the answers a person gave on the card; safe to call twice.
    fn deliver_answers(&self, task_id: &str) -> impl std::future::Future<Output = ()> + Send;
    fn reconcile(&self, boot: bool) -> impl std::future::Future<Output = ()> + Send;
    fn mark_interrupted(&self, by: &str) -> u32;
    fn admission_preview(&self, project_id: Option<&str>) -> Option<Value>;
    fn child_admission_preview(&self) -> Option<Value>;
    fn memory_queue_snapshot(&self) -> Value;
    fn dispatch_work(&self) -> Value;
    fn sample_card_weight(&self, tree_gb: Option<f64>);
    /// Is the whole queue held because the computer is hot?
    fn heat_holds(&self) -> bool;
    fn start_anyway(&self, project_id: &str, task_id: &str) -> impl std::future::Future<Output = StartAnyway> + Send;
    fn shutdown(&self);
    fn is_in_flight(&self, task_id: &str) -> bool;
    fn reassign_from_forbidden(&self, task: &Task, dispatch_model: Option<&str>) -> bool;
    fn emit_task(&self, task: &Task);
    fn busy_count(&self) -> usize;
    fn busy_ids(&self) -> Vec<String>;
    fn node_status(&self) -> Vec<Value>;
    fn busy_session_keys(&self) -> Vec<String>;
    fn busy_turns(&self) -> Vec<Run>;
    /// What the card's run on another machine said it is doing at the last poll.
    fn node_run_doing(&self, task_id: &str) -> Option<Value>;
    fn node_runs_on(&self, machine_id: &str) -> Vec<Run>;
    fn node_launches_in_flight(&self) -> Vec<Run>;
    fn park_node_run(&self, task_id: &str, note: &str) -> impl std::future::Future<Output = Option<bool>> + Send;
    fn drain(&self, reason: &str);
    fn undrain(&self, reason: &str);
    fn revoke_delegated_capability(&self, capability_id: &str) -> impl std::future::Future<Output = Result<usize, String>> + Send;
}
