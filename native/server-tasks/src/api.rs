//! Types and public functions of the crate.
//!
//! Field order is the order Bun writes the JSON keys in. An `Option` that is
//! skipped when `None` is a key Bun leaves out; one that is not skipped is
//! written as `null`.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use topics_server_core::rusqlite::Connection;

use crate::ports::Ports;
use crate::{Sweep, WaitBranch, WaitSeat};

/// `TaskServiceError`: `code` is what the routes map to an HTTP status.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskError {
    pub code: String,
    pub message: String,
}

impl TaskError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.into(), message: message.into() }
    }
    /// A function whose body has not landed yet.
    pub fn pending(what: &str) -> Self {
        Self::new("not_ported", format!("{what} is not ported yet"))
    }
}

impl std::fmt::Display for TaskError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for TaskError {}

impl From<topics_server_core::rusqlite::Error> for TaskError {
    fn from(error: topics_server_core::rusqlite::Error) -> Self {
        Self::new("database", error.to_string())
    }
}

pub type Result<T> = std::result::Result<T, TaskError>;

/// A nullable field of a patch: absent, `null`, or a value.
pub type Patch<T> = Option<Option<T>>;

fn present<'de, D, T>(d: D) -> std::result::Result<Patch<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(d).map(Some)
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Actor {
    #[default]
    Human,
    Agent,
}

/// One broken link of the dependency chain.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChainBreak {
    pub task_id: String,
    pub project_id: String,
    /// `no_reason`, `unassigned`, `unqueued`, `stalled_blocker` or `orphan_step`.
    pub kind: &'static str,
    /// The card the cure acts on, when it is not this one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChainHeal {
    /// Todo cards the dispatcher has to take in (`on_enter_todo`).
    pub enter_todo: Vec<Task>,
    /// Every card written, for the board.
    pub changed: Vec<Task>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Task {
    pub id: String,
    pub project_id: String,
    pub text: String,
    pub description: Option<String>,
    pub description_preview: Option<String>,
    pub status: String,
    pub priority: i64,
    pub kanban_order: f64,
    pub assigned_to: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub assigned_topic_id: Option<String>,
    pub topic_id: Option<String>,
    pub archived: bool,
    pub dispatch_state: Option<String>,
    pub dispatch_attempts: i64,
    pub dispatch_error: Option<String>,
    pub dispatch_deferred_until: Option<String>,
    pub wait_streak: i64,
    pub wait_reason: Option<String>,
    pub wait_since: Option<String>,
    pub dispatch_weight: Option<String>,
    pub parent_task_id: Option<String>,
    pub url_probe_status: Option<String>,
    pub preview_image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_images: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checks_progress: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checks_ci: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub claude_task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url_probe_checked_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub landing_checked_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub due_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requires: Option<Vec<String>>,
    /// `{ by, at }`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scheduled: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wake_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan_comment_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_progress_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interrupted_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_url: Option<String>,
    pub preview_retired_at: Option<String>,
    pub preview_retired_reason: Option<String>,
    pub preview_rejected: Vec<String>,
    pub plan_first: bool,
    pub agent_ms: i64,
    /// Start of the open stretch of the work clock; absent while it is stopped.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work_since: Option<String>,
    /// `{ since, reason }`: the run is open and waits.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work_held: Option<Value>,
    /// `{ firstMs, reviseAtMs, revisedMs }`, what the card left with.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimate: Option<Value>,
    pub agent_tokens: i64,
    pub agent_cache_read_tokens: i64,
    pub agent_cost_cents: f64,
    pub priority_auto: bool,
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_effort: Option<String>,
    pub topics_routing: Option<bool>,
    pub machine_id: Option<String>,
    pub stay_local: bool,
    pub auto_merge_intent: String,
    /// `CardOwnership`: who does each step, only when somebody chose something.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ownership: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overflow_skip_machine: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overflow_skip_machines: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overflowed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prior_branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub past_delivery_branches: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prior_uncommitted_files: Option<i64>,
    pub created_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bar: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_missing: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opener_topic_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opener_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opener_agent: Option<String>,
    /// `{ topicId, name, kind, place?, agent? }`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub human_ask: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub human_ask_class: Option<String>,
    /// Who asked `human_ask`: "agent", or null (the server's own notice, or no question). Always written.
    pub human_ask_author: Option<String>,
    /// `humanAskOptions`, `humanAskShort` and the others, of the question this card asks (`ask_fields`).
    #[serde(flatten)]
    pub ask_fields: serde_json::Map<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub land_intent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub land_intent_commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_computer_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegated_start_capability_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_initiator_person_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_initiator_person_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_initiator_device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_initiator_device_name: Option<String>,
    pub effort: Option<String>,
    pub blocked_by_task_id: Option<String>,
    /// `{ id, text, status, archived }`: the first blocker still open, else the first.
    pub blocked_by: Option<Value>,
    /// Every card this one comes after, with `done` on each.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub blockers: Vec<Value>,
    /// The cards that come after this one.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub blocking: Vec<Value>,
    /// What a still card waits for (`cards`, `proposal`, `time`, `person`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub waits_on: Option<Value>,
    pub subtask_work: Option<Value>,
    pub waiting_on_count: i64,
    pub awaiting_answer: bool,
    /// Whose turn a card in review is (`CardReviewPlace`), decided once by the server.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review_place: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wait_on_person: Option<Value>,
    /// What its agent asks while it goes on working: answered on the card.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub open_questions: Vec<Value>,
    /// Answers given on the card that its agent has not received yet.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub owed_answers: Vec<Value>,
    pub queue_reason: Option<Value>,
    pub delivery_branch: Option<String>,
    pub delivery_commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prior_commit: Option<String>,
    pub review_at: Option<String>,
    pub delivery_files_changed: Option<i64>,
    pub delivery_insertions: Option<i64>,
    pub delivery_deletions: Option<i64>,
    pub delivery_uncommitted_files: Option<i64>,
    pub landing_state: Option<String>,
    pub deploy_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deploy_command_at_propose: Option<String>,
    pub checks_state: Option<String>,
    pub checks_at: Option<String>,
    pub checks_commit: Option<String>,
    pub checks: Option<Value>,
    pub delivered_by: Option<String>,
    pub delivered_reason: Option<String>,
    pub done_actor: Option<String>,
    pub reopened_at: Option<String>,
    pub reopened_by: Option<String>,
    pub reopened_actor: Option<String>,
    pub reuse_blocker_context: bool,
    pub subtask_count: i64,
    pub subtask_done_count: i64,
    pub user_comment_count: i64,
    /// `[{ label, source }]`.
    pub labels: Vec<Value>,
    pub recent_comments: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtask_review_count: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_actor_person_name: Patch<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_actor_device_name: Patch<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskComment {
    pub id: String,
    pub task_id: String,
    pub author: String,
    pub content: String,
    pub mentions: Vec<Value>,
    pub media: Vec<Value>,
    pub created_at: String,
    /// `comment`, `status`, `review-note`, `service` or `delivery`.
    pub kind: String,
    pub message_id: Option<String>,
    pub origin: Option<String>,
    pub quiet: Option<bool>,
    pub agent_note: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor_person_name: Patch<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor_device_name: Patch<String>,
    /// Resolved at read time from `author` (`agent:<topicId>`), never stored: the
    /// session that wrote, with the name it has today (CHAT-AGENTMSG-02).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender: Option<Value>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreateTaskInput {
    pub project_id: String,
    pub text: String,
    pub description: Option<String>,
    pub agent_id: Option<String>,
    pub priority: Option<f64>,
    pub assigned_to: Option<String>,
    pub status: Option<String>,
    pub chat_id: Option<String>,
    pub idempotency_key: Option<String>,
    pub fingerprint: Option<String>,
    pub parent_task_id: Option<String>,
    pub plan_first: Option<bool>,
    pub requires: Option<Vec<String>>,
    pub model: Option<String>,
    pub topics_routing: Option<bool>,
    /// Absent takes the board's dispatch machine; `null` is this machine.
    #[serde(deserialize_with = "present")]
    pub machine_id: Patch<String>,
    pub stay_local: Option<bool>,
    pub stay_local_reason: Option<String>,
    pub base_branch: Option<String>,
    pub blocked_by_task_id: Option<String>,
    /// The whole list; wins over `blocked_by_task_id`.
    pub blocked_by_task_ids: Option<Vec<String>>,
    pub reuse_blocker_context: Option<bool>,
    pub created_by_topic_id: Option<String>,
    pub created_by: Option<String>,
    pub created_source: Option<String>,
    pub origin_topic_id: Option<String>,
    pub channel_topic_id: Option<String>,
    pub bar: Option<String>,
    pub stage: Option<String>,
    pub human_ask: Option<String>,
    pub human_ask_class: Option<String>,
    pub auto_merge_intent: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateTaskPatch {
    pub text: Option<String>,
    #[serde(deserialize_with = "present")]
    pub description: Patch<String>,
    pub status: Option<String>,
    pub priority: Option<f64>,
    #[serde(deserialize_with = "present")]
    pub assigned_to: Patch<String>,
    #[serde(deserialize_with = "present")]
    pub due_date: Patch<String>,
    /// `{ by, at }`.
    #[serde(deserialize_with = "present")]
    pub scheduled: Patch<Value>,
    #[serde(deserialize_with = "present")]
    pub wake_at: Patch<String>,
    pub kanban_order: Option<f64>,
    #[serde(deserialize_with = "present")]
    pub output_url: Patch<String>,
    #[serde(deserialize_with = "present")]
    pub preview_image: Patch<String>,
    pub completed_at: Option<String>,
    pub summary: Option<String>,
    #[serde(deserialize_with = "present")]
    pub model: Patch<String>,
    #[serde(deserialize_with = "present")]
    pub topics_routing: Patch<bool>,
    #[serde(deserialize_with = "present")]
    pub machine_id: Patch<String>,
    pub stay_local: Option<bool>,
    #[serde(deserialize_with = "present")]
    pub stay_local_until: Patch<String>,
    #[serde(deserialize_with = "present")]
    pub stay_local_reason: Patch<String>,
    /// `{ machineId, until }`.
    #[serde(deserialize_with = "present")]
    pub overflow_skip: Patch<Value>,
    pub auto_merge_intent: Option<String>,
    #[serde(deserialize_with = "present")]
    pub bar: Patch<String>,
    #[serde(deserialize_with = "present")]
    pub created_source: Patch<String>,
    #[serde(deserialize_with = "present")]
    pub channel_topic_id: Patch<String>,
    #[serde(deserialize_with = "present")]
    pub blocked_by_task_id: Patch<String>,
    /// The whole list of blockers; wins over `blocked_by_task_id`.
    pub blocked_by_task_ids: Option<Vec<String>>,
    pub reuse_blocker_context: Option<bool>,
    pub plan_first: Option<bool>,
    #[serde(deserialize_with = "present")]
    pub requires: Patch<Vec<String>>,
    #[serde(deserialize_with = "present")]
    pub parent_task_id: Patch<String>,
    #[serde(deserialize_with = "present")]
    pub stage: Patch<String>,
    #[serde(deserialize_with = "present")]
    pub human_ask: Patch<String>,
    #[serde(deserialize_with = "present")]
    pub human_ask_class: Patch<String>,
    #[serde(deserialize_with = "present")]
    pub human_ask_options: Patch<Vec<String>>,
    pub human_ask_short: Patch<String>,
    pub human_ask_yes: Patch<String>,
    pub human_ask_kind: Patch<String>,
    pub human_ask_topic: Patch<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ListTasksInput {
    /// `project` or `all`.
    pub scope: String,
    pub project_id: Option<String>,
    pub include_child_boards: Option<bool>,
    pub status: Option<String>,
    pub roots_only: Option<bool>,
    pub include_orphan_subtasks: Option<bool>,
    pub labels: Option<Vec<String>>,
    pub archived: Option<bool>,
    pub ids: Option<Vec<String>>,
    pub done_limit: Option<i64>,
    pub keep_read_done: Option<bool>,
    pub with_description: Option<bool>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SystemAction {
    pub reason: String,
    pub close_proof: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateArgs {
    pub task_id: String,
    pub actor: Actor,
    pub by: String,
    pub patch: UpdateTaskPatch,
    pub project_id: Option<String>,
    pub agent_topic_id: Option<String>,
    pub status_reason: Option<String>,
    pub message_id: Option<String>,
    pub origin: Option<String>,
    pub as_coordinator: Option<bool>,
    pub system_action: Option<SystemAction>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AddCommentArgs {
    /// The id it takes, when its caller already wrote it elsewhere.
    pub id: Option<String>,
    pub task_id: String,
    pub author: String,
    pub content: String,
    pub mentions: Option<Vec<String>>,
    pub media: Option<Vec<String>>,
    pub project_id: Option<String>,
    pub question_options: Option<Vec<String>>,
    pub kind: Option<String>,
    pub once: Option<bool>,
    /// One slot or several.
    pub replaces: Option<Value>,
    pub message_id: Option<String>,
    pub origin: Option<String>,
    pub quiet: Option<bool>,
    pub agent_note: Option<bool>,
}

/// The decision on a card in review. `decision` is `approve` or `reject`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReviewDecisionArgs {
    pub task_id: String,
    pub by: String,
    pub decision: String,
    pub comment: Option<String>,
    pub project_id: Option<String>,
    pub origin: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDetail {
    pub task: Task,
    pub comments: Vec<TaskComment>,
    pub children: Vec<Task>,
}

/// `resolveParkedChildren`: the parent back in the queue and what became of its steps.
#[derive(Debug, Clone, Serialize)]
pub struct ParkedResolution {
    pub task: Task,
    pub children: Vec<Task>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeOutcome {
    pub survivor: Task,
    pub merged: Task,
    pub moved_comments: i64,
    pub moved_children: i64,
    pub moved_blockers: i64,
}

/// The board operations, on one connection. Writers call it inside
/// `Db::write`, readers inside `Db::read`.
pub struct TaskService<'a> {
    pub db: &'a Connection,
    pub ports: &'a dyn Ports,
}

impl<'a> TaskService<'a> {
    pub fn new(db: &'a Connection, ports: &'a dyn Ports) -> Self {
        Self { db, ports }
    }
}

/// Each method is implemented in the module of the same area under `service`.
impl TaskService<'_> {
    /// What a person (or another agent) said after sending the card back and the
    /// card's agent has not been handed yet.
    pub fn pending_reopen(&self, task_id: &str) -> Result<Option<Value>> {
        crate::service::comments::pending_reopen(self, task_id)
    }
    pub fn get(&self, task_id:&str, project_id:Option<&str>) -> Result<Option<TaskDetail>> {
        crate::service::query::get(self, task_id, project_id)
    }
    /// `releaseWaitsOnBlocker`: the one place that wakes the cards waiting on another.
    pub fn release_waits_on_blocker(&self, blocker_id:&str, at:&str) -> Result<()> {
        crate::service::core::release_waits_on_blocker(self, blocker_id, at)
    }
    /// The card's preview, the one write of it. `promoted`: the picture takes the
    /// place of a retired one.
    /// The status line of a card's thread, best effort.
    pub fn log_status(&self, task_id: &str, from: &str, to: &str, by: &str, reason: Option<&str>, origin: Option<&str>) {
        crate::service::core::log_status(self, task_id, from, to, by, reason, origin)
    }

    /// A child left flight: the parent stops waiting, or asks about parked steps.
    pub fn child_left_flight(&self, parent_id: &str, by: &str) {
        crate::service::core::child_left_flight(self, parent_id, by, &|id, by| self.ask_parked_children(id, Some(by), false).map(|_| ()))
    }

    pub fn set_preview_image(&self, task_id:&str, path:&str, at:&str, promoted:bool) -> Result<()> {
        crate::service::core::set_preview_image(self, task_id, path, at, promoted)
    }
    pub fn cards_by_ids(&self, ids:&[String]) -> Result<Vec<Task>> {
        crate::service::query::cards_by_ids(self, ids)
    }
    pub fn framing_mark(&self, task_id:&str) -> Result<Option<Value>> {
        crate::service::query::framing_mark(self, task_id)
    }
    pub fn list(&self, input:&ListTasksInput) -> Result<Vec<Task>> {
        crate::service::query::list(self, input)
    }
    /// The rows a project board draws, already written as JSON.
    pub fn project_list_json(&self, input:&ListTasksInput) -> Result<String> {
        crate::service::query::project_list_json(self, input)
    }
    pub fn count_done(&self, input:&ListTasksInput) -> Result<i64> {
        crate::service::query::count_done(self, input)
    }
    pub fn find_duplicates(&self, project_id:&str, text:&str, exclude_task_id:Option<&str>, limit:Option<usize>, roots_only:bool) -> Result<Vec<Value>> {
        crate::service::query::find_duplicates(self, project_id, text, exclude_task_id, limit, roots_only)
    }
    pub fn find_open_twin(&self, project_id:&str, text:Option<&str>, idempotency_key:Option<&str>, fingerprint:Option<&str>, roots_only:bool) -> Result<Option<Task>> {
        crate::service::query::find_open_twin(self, project_id, text, idempotency_key, fingerprint, roots_only)
    }
    pub fn find_closed_twin(&self, project_id:&str, fingerprint:&str, since_ms:i64, roots_only:bool) -> Result<Option<Task>> {
        crate::service::query::find_closed_twin(self, project_id, fingerprint, since_ms, roots_only)
    }
    pub fn is_archived(&self, task_id:&str) -> Result<bool> {
        crate::service::query::is_archived(self, task_id)
    }
    pub fn bound_root_of(&self, task_id:&str) -> Result<Option<Task>> {
        crate::service::query::bound_root_of(self, task_id)
    }
    pub fn task_by_id_prefix(&self, id8:&str) -> Result<Option<Value>> {
        crate::service::query::task_by_id_prefix(self, id8)
    }
    pub fn get_board_settings(&self, project_id:&str) -> Result<Value> {
        crate::service::query::get_board_settings(self, project_id)
    }
    pub fn board_project_for_topic(&self, topic_id:&str) -> Result<Option<String>> {
        crate::service::query::board_project_for_topic(self, topic_id)
    }
    pub fn task_for_topic(&self, topic_id:&str) -> Result<Option<Value>> {
        crate::service::query::task_for_topic(self, topic_id)
    }
    pub fn task_id_of_topic(&self, topic_id:&str) -> Result<Option<String>> {
        crate::service::query::task_id_of_topic(self, topic_id)
    }
    pub fn boards_with_queued_todos(&self) -> Result<Vec<String>> {
        crate::service::query::boards_with_queued_todos(self)
    }
    pub fn memory_waiter_ids(&self) -> Result<Vec<String>> {
        crate::service::query::memory_waiter_ids(self)
    }
    pub fn queue_cards(&self, ids:&[String]) -> Result<Vec<Value>> {
        crate::service::query::queue_cards(self, ids)
    }
    /// The links of the chain that are broken right now.
    pub fn chain_check(&self) -> Result<Vec<ChainBreak>> {
        crate::service::deps::chain_check(self)
    }
    /// Mends what `chain_check` finds; `busy` names the cards a turn is on.
    pub fn chain_heal(&self, busy: &dyn Fn(&str) -> bool) -> Result<ChainHeal> {
        crate::service::deps::chain_heal(self, busy)
    }
    pub fn list_blocked_by(&self, task_id:&str) -> Result<Vec<Task>> {
        crate::service::query::list_blocked_by(self, task_id)
    }
    pub fn is_dispatch_blocked(&self, task_id:&str) -> Result<bool> {
        crate::service::query::is_dispatch_blocked(self, task_id)
    }
    pub fn add_comment(&self, args:&AddCommentArgs) -> Result<TaskComment> {
        crate::service::comments::add_comment(self, args)
    }
    pub fn recheck_recent_deliveries(&self, since_iso:&str) -> Result<i64> {
        crate::service::comments::recheck_recent_deliveries(self, since_iso)
    }
    pub fn claim_interruption(&self, task_id:&str, note:&str, by:Option<&str>, slot:Option<&serde_json::Value>) -> Result<Option<TaskComment>> {
        crate::service::comments::claim_interruption(self, task_id, note, by, slot)
    }
    pub fn claim_nudge(&self, task_id:&str, text:&str) -> Result<String> {
        crate::service::comments::claim_nudge(self, task_id, text)
    }
    pub fn mark_interrupted(&self, task_ids:&[String], by:&str) -> Result<i64> {
        crate::service::comments::mark_interrupted(self, task_ids, by)
    }
    pub fn note_stranded(&self, task_id:&str, note:&str) -> Result<Option<TaskComment>> {
        crate::service::comments::note_stranded(self, task_id, note)
    }
    pub fn create(&self, input:&CreateTaskInput) -> Result<Task> {
        crate::service::write::create(self, input)
    }
    pub fn assert_archivable(&self, task_id:&str, project_id:Option<&str>, detaching_open_children:bool) -> Result<()> {
        crate::service::write::assert_archivable(self, task_id, project_id, detaching_open_children)
    }
    pub fn archive(&self, task_id:&str, project_id:Option<&str>, exclude_dependent_ids:&[String]) -> Result<Task> {
        crate::service::write::archive(self, task_id, project_id, exclude_dependent_ids)
    }
    pub fn check_archive_owner_quote(&self, task_id:&str, with_children:bool, note:&str) -> Result<()> {
        crate::service::owner_request::check_archive_owner_quote(self.db, task_id, with_children, note)
    }
    pub fn detach_open_children(&self, task_id:&str, project_id:Option<&str>) -> Result<Vec<String>> {
        crate::service::write::detach_open_children(self, task_id, project_id)
    }
    pub fn restore(&self, task_id:&str, project_id:Option<&str>) -> Result<Option<Task>> {
        crate::service::write::restore(self, task_id, project_id)
    }
    pub fn move_to_project(&self, task_id:&str, to_project_id:&str, project_id:Option<&str>) -> Result<Task> {
        crate::service::write::move_to_project(self, task_id, to_project_id, project_id)
    }
    pub fn set_url_probe_status(&self, task_id:&str, status:&str, checked_at:&str) -> Result<Task> {
        crate::service::write::set_url_probe_status(self, task_id, status, checked_at)
    }
    pub fn record_checks(&self, args:&Value) -> Result<Task> {
        crate::service::write::record_checks(self, args)
    }
    pub fn clear_checks_commit(&self, task_id:&str) -> Result<bool> {
        crate::service::write::clear_checks_commit(self, task_id)
    }
    pub fn clear_stale_checks_runs(&self, is_live:&dyn Fn(&str) -> bool) -> Result<Vec<String>> {
        crate::service::write::clear_stale_checks_runs(self, is_live)
    }
    pub fn set_labels(&self, task_id:&str, labels:&[String], actor:Actor, source:&str, project_id:Option<&str>) -> Result<Task> {
        crate::service::write::set_labels(self, task_id, labels, actor, source, project_id)
    }
    pub fn derive_labels_from_diff(&self, task_id:&str, files:&[Value]) -> Result<Option<Task>> {
        crate::service::write::derive_labels_from_diff(self, task_id, files)
    }
    pub fn update_board_settings(&self, project_id:&str, patch:&Value) -> Result<Value> {
        crate::service::write::update_board_settings(self, project_id, patch)
    }
    pub fn update(&self, args:&UpdateArgs) -> Result<Task> {
        crate::service::status::update(self, args)
    }
    pub fn claim(&self, args:&Value) -> Result<Option<Task>> {
        crate::service::status::claim(self, args)
    }
    pub fn release(&self, args:&Value) -> Result<Task> {
        crate::service::status::release(self, args)
    }
    /// The first half of a wait: the card as it is now. [`WaitSeat::ask_branch`] asks git
    /// with the connection given back, then [`Self::defer_for_wait`] writes.
    pub fn wait_seat(&self, task_id:&str) -> Result<WaitSeat> {
        crate::service::status::wait_seat(self, task_id)
    }
    /// The card, waiting or where somebody moved it after its branch was asked. The inner
    /// error is a card that changed chat: nothing was written, its branch is asked again.
    pub fn defer_for_wait(&self, args:&Value, asked:&WaitBranch) -> Result<std::result::Result<Task, WaitSeat>> {
        crate::service::status::defer_for_wait(self, args, asked)
    }
    pub fn bump_dispatch_attempt(&self, task_id:&str, max_attempts:i64) -> Result<Option<Task>> {
        crate::service::status::bump_dispatch_attempt(self, task_id, max_attempts)
    }
    pub fn overflow_to_machine(&self, args:&Value) -> Result<Option<Task>> {
        crate::service::status::overflow_to_machine(self, args)
    }
    pub fn has_heavy_in_flight(&self) -> Result<bool> {
        crate::service::status::has_heavy_in_flight(self)
    }
    pub fn live_agents(&self, project_id:Option<&str>) -> Result<i64> {
        crate::service::status::live_agents(self, project_id)
    }
    pub fn count_on_machine(&self, machine_id:&str) -> Result<i64> {
        crate::service::status::count_on_machine(self, machine_id)
    }
    pub fn count_running_on_machine(&self, machine_id:&str, except_task_id:Option<&str>) -> Result<i64> {
        crate::service::status::count_running_on_machine(self, machine_id, except_task_id)
    }
    pub fn resting_on_machine(&self, machine_id:&str) -> Result<Vec<String>> {
        crate::service::status::resting_on_machine(self, machine_id)
    }
    pub fn ask_parked_children(&self, task_id:&str, by:Option<&str>, even_if_live:bool) -> Result<Option<Task>> {
        crate::service::status::ask_parked_children(self, task_id, by, even_if_live)
    }
    /// The boards a timed sweep has a card on, read before asking anything about them.
    pub fn sweep_boards(&self, sweep:Sweep) -> Result<Vec<String>> {
        crate::service::status::sweep_boards(self, sweep)
    }
    pub fn sweep_parked_children(&self, by:Option<&str>, eligible:&dyn Fn(&str) -> bool) -> Result<Vec<Task>> {
        crate::service::status::sweep_parked_children(self, by, eligible)
    }
    pub fn waited_out_if_capped(&self, task_id:&str) -> Result<Option<Task>> {
        crate::service::status::waited_out_if_capped(self, task_id)
    }
    pub fn sweep_machine_waited_out(&self, eligible:&dyn Fn(&str) -> bool) -> Result<Vec<Task>> {
        crate::service::status::sweep_machine_waited_out(self, eligible)
    }
    pub fn sweep_waited_out(&self, eligible:&dyn Fn(&str) -> bool, busy:&dyn Fn(&str) -> bool) -> Result<Vec<Task>> {
        crate::service::status::sweep_waited_out(self, eligible, busy)
    }
    pub fn sweep_unresolved_project_parked(&self, resolvable:&dyn Fn(&str) -> bool) -> Result<Vec<Task>> {
        crate::service::status::sweep_unresolved_project_parked(self, resolvable)
    }
    pub fn sweep_unowned_backlog(&self) -> Result<Vec<Task>> {
        crate::service::status::sweep_unowned_backlog(self)
    }
    pub fn set_dispatch_state(&self, task_id:&str, state:Option<&str>, error:Patch<&str>) -> Result<Task> {
        crate::service::status::set_dispatch_state(self, task_id, state, error)
    }
    pub fn set_dispatch_weight(&self, task_id:&str, weight:Option<&str>) -> Result<Task> {
        crate::service::status::set_dispatch_weight(self, task_id, weight)
    }
    pub fn get_global_auto_dispatch(&self) -> Result<bool> {
        crate::service::status::get_global_auto_dispatch(self)
    }
    pub fn set_global_auto_dispatch(&self, on:bool) -> Result<bool> {
        crate::service::status::set_global_auto_dispatch(self, on)
    }
    pub fn get_global_cap(&self) -> Result<Value> {
        crate::service::status::get_global_cap(self)
    }
    pub fn set_global_cap(&self, patch:&Value) -> Result<Value> {
        crate::service::status::set_global_cap(self, patch)
    }
    pub fn project_paused(&self, project_id:Option<&str>) -> Result<bool> {
        crate::service::status::project_paused(self, project_id)
    }
    pub fn get_checks_mem_floor_gb(&self) -> Result<f64> {
        crate::service::status::get_checks_mem_floor_gb(self)
    }
    pub fn set_checks_mem_floor_gb(&self, gb:f64) -> Result<f64> {
        crate::service::status::set_checks_mem_floor_gb(self, gb)
    }
    pub fn agent_spend_clears_at(&self, cap_cents:f64) -> Result<Option<f64>> {
        crate::service::status::agent_spend_clears_at(self, cap_cents)
    }
    pub fn bind_topic(&self, task_id:&str, topic_id:&str, fresh_session:bool, own_chat:bool) -> Result<Task> {
        crate::service::worktree::bind_topic(self, task_id, topic_id, fresh_session, own_chat)
    }
    pub fn start_work(&self, task_id:&str, reason:Option<&str>) -> Result<Option<Task>> {
        crate::service::work_clock::start_work(self, task_id, reason)
    }
    pub fn book_work(&self, task_id:&str, went_on:bool) -> Result<Option<Task>> {
        crate::service::work_clock::book_work(self, task_id, went_on)
    }
    pub fn hold_work(&self, task_id:&str, reason:&str) -> Result<Option<Task>> {
        crate::service::work_clock::hold_work(self, task_id, reason)
    }
    pub fn stop_work(&self, task_id:&str, last_alive_at:Option<i64>) -> Result<Option<Task>> {
        crate::service::work_clock::stop_work(self, task_id, last_alive_at)
    }
    pub fn work_clock_of(&self, task_id:&str) -> Result<Option<Value>> {
        crate::service::work_clock::work_clock_of(self, task_id)
    }
    pub fn stop_forgotten_work(&self, running:&dyn Fn(&str) -> bool) -> Result<Vec<Task>> {
        crate::service::work_clock::stop_forgotten_work(self, running)
    }
    pub fn raise_agent_usage(&self, args:&Value) -> Result<Task> {
        crate::service::worktree::raise_agent_usage(self, args)
    }
    pub fn node_run_of(&self, task_id:&str) -> Result<Option<String>> {
        crate::service::worktree::node_run_of(self, task_id)
    }
    pub fn node_run_briefed_at(&self, task_id:&str) -> Result<Option<String>> {
        crate::service::worktree::node_run_briefed_at(self, task_id)
    }
    pub fn set_node_run(&self, task_id:&str, run_id:Option<&str>, briefed_at:Option<&str>) -> Result<()> {
        crate::service::worktree::set_node_run(self, task_id, run_id, briefed_at)
    }
    pub fn node_run_is_open(&self, task_id:&str) -> Result<bool> {
        crate::service::worktree::node_run_is_open(self, task_id)
    }
    pub fn close_node_run(&self, task_id:&str) -> Result<()> {
        crate::service::worktree::close_node_run(self, task_id)
    }
    pub fn retired_node_runs(&self) -> Result<Vec<Value>> {
        crate::service::worktree::retired_node_runs(self)
    }
    pub fn set_model(&self, task_id:&str, model:Option<&str>, effort:Patch<&str>) -> Result<Task> {
        crate::service::worktree::set_model(self, task_id, model, effort)
    }
    /// `decision` is `requeue`, `promote` or `archive`.
    pub fn resolve_parked_children(&self, task_id: &str, decision: &str, by: Option<&str>) -> Result<Option<ParkedResolution>> {
        crate::service::status::resolve_parked_children(self, task_id, decision, by)
    }

    /// As [`Self::resolve_parked_children`], with the request's note for the owner's-words gate (`None` = exempt).
    pub fn resolve_parked_children_quoted(&self, task_id: &str, decision: &str, by: Option<&str>, archive_note: Option<&str>) -> Result<Option<ParkedResolution>> {
        crate::service::status::resolve_parked_children_quoted(self, task_id, decision, by, archive_note)
    }
    pub fn get_spend_caps(&self) -> Result<Value> {
        crate::service::status::get_spend_caps(self)
    }
    pub fn set_spend_caps(&self, patch: &Value) -> Result<Value> {
        crate::service::status::set_spend_caps(self, patch)
    }
    pub fn agent_spend(&self) -> Result<Value> {
        crate::service::status::agent_spend(self)
    }
    pub fn review_decision(&self, args: &ReviewDecisionArgs) -> Result<Task> {
        crate::service::land::review_decision(self, args)
    }
    pub fn merge(&self, task_id: &str, into_task_id: &str, by: &str, project_id: Option<&str>) -> Result<MergeOutcome> {
        crate::service::land::merge(self, task_id, into_task_id, by, project_id)
    }
    pub fn set_delivery_branch(&self, task_id: &str, branch: &str) -> Result<()> {
        crate::service::land::set_delivery_branch(self, task_id, branch)
    }
    pub fn record_landing_state(&self, task_id: &str, state: &str, checked_at: &str, witnessed: bool) -> Result<()> {
        crate::service::land::record_landing_state(self, task_id, state, checked_at, witnessed)
    }
    /// The card as it is when the command is blank; `None` when there is none.
    pub fn propose_deploy(&self, task_id: &str, command: &str) -> Result<Option<Task>> {
        crate::service::land::propose_deploy(self, task_id, command)
    }
    /// The command to run, once per proposal.
    pub fn begin_deploy(&self, task_id: &str) -> Result<Option<String>> {
        crate::service::land::begin_deploy(self, task_id)
    }
    pub fn finish_deploy(&self, task_id: &str, ok: bool, detail: &str) -> Result<Task> {
        crate::service::land::finish_deploy(self, task_id, ok, detail)
    }
}

/// `MACHINE_TURNS_FULL` of `dispatch-block-signal.ts`: the queue reason of a card
/// held by the machine ceiling on turns.
pub fn machine_turns_full_reason() -> String {
    format!("Il {} è pieno: troppi turni al lavoro insieme. Riparte appena si libera un posto, o passa a un'altra macchina.", machine_noun()) // allow-italian: task queue reason
}

/// `MACHINE_HOT`: the same wait while the computer is hot.
pub fn machine_hot_reason() -> String {
    format!("Il {} è molto carico: la card aspetta che scenda e riparte da sola, o passa a un'altra macchina.", machine_noun()) // allow-italian: task queue reason
}

fn machine_noun() -> &'static str {
    if cfg!(target_os = "macos") {
        "Mac"
    } else {
        "computer"
    }
}

/// The card says which machine is full, or that the heat holds it (`namedBlock`).
pub(crate) fn with_machine(mut block: Value) -> Value {
    if block["reason"].as_str() == Some(machine_hot_reason().as_str()) {
        block["heat"] = true.into();
    }
    if block["reason"].as_str() == Some(machine_turns_full_reason().as_str()) {
        block["machine"] = machine_noun().into();
    }
    block
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers TURN-CEILING-05
    #[test]
    fn a_card_held_by_the_heat_says_so_and_a_full_machine_is_named() {
        let named = |reason: String| with_machine(serde_json::json!({ "kind": "pressure", "reason": reason }));
        assert_eq!((&named(machine_hot_reason())["heat"], &named(machine_hot_reason())["machine"]), (&Value::Bool(true), &Value::Null));
        assert_eq!((&named(machine_turns_full_reason())["machine"], &named(machine_turns_full_reason())["heat"]), (&machine_noun().into(), &Value::Null));
    }
}
