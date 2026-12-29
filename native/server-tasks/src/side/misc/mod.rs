//! Services that write cards from outside the board service: duplicate
//! requests, board actions, board aliases and the dispatcher's reads.

pub mod board_actions;
pub mod board_alias;
pub mod cure;
pub mod dedupe;
pub mod timer_reads;

use serde_json::Value;

use crate::api::*;

/// The board operations these services call: the narrow service Bun passes them.
pub trait CardWrites {
    fn get(&self, task_id: &str, project_id: Option<&str>) -> Result<Option<TaskDetail>>;
    fn update(&self, args: &UpdateArgs) -> Result<Task>;
    fn find_open_twin(&self, project_id: &str, text: Option<&str>, idempotency_key: Option<&str>, fingerprint: Option<&str>, roots_only: bool) -> Result<Option<Task>>;
    fn find_closed_twin(&self, project_id: &str, fingerprint: &str, since_ms: i64, roots_only: bool) -> Result<Option<Task>>;
    fn find_duplicates(&self, project_id: &str, text: &str, limit: usize, roots_only: bool) -> Result<Vec<Value>>;
    fn add_comment(&self, args: &AddCommentArgs) -> Result<TaskComment>;
    /// `{ task, children }`, or `None` when the question is already answered. `archive_note`: the request's note, `None` = exempt.
    fn resolve_parked_children(&self, task_id: &str, decision: &str, by: &str, archive_note: Option<&str>) -> Result<Option<Value>>;
}

impl CardWrites for TaskService<'_> {
    fn resolve_parked_children(&self, task_id: &str, decision: &str, by: &str, archive_note: Option<&str>) -> Result<Option<Value>> {
        let outcome = TaskService::resolve_parked_children_quoted(self, task_id, decision, Some(by), archive_note)?;
        outcome.map(serde_json::to_value).transpose().map_err(|e| crate::api::TaskError::new("internal", e.to_string()))
    }
    fn get(&self, task_id: &str, project_id: Option<&str>) -> Result<Option<TaskDetail>> {
        TaskService::get(self, task_id, project_id)
    }
    fn update(&self, args: &UpdateArgs) -> Result<Task> {
        TaskService::update(self, args)
    }
    fn find_open_twin(&self, project_id: &str, text: Option<&str>, idempotency_key: Option<&str>, fingerprint: Option<&str>, roots_only: bool) -> Result<Option<Task>> {
        TaskService::find_open_twin(self, project_id, text, idempotency_key, fingerprint, roots_only)
    }
    fn find_closed_twin(&self, project_id: &str, fingerprint: &str, since_ms: i64, roots_only: bool) -> Result<Option<Task>> {
        TaskService::find_closed_twin(self, project_id, fingerprint, since_ms, roots_only)
    }
    fn find_duplicates(&self, project_id: &str, text: &str, limit: usize, roots_only: bool) -> Result<Vec<Value>> {
        TaskService::find_duplicates(self, project_id, text, None, Some(limit), roots_only)
    }
    fn add_comment(&self, args: &AddCommentArgs) -> Result<TaskComment> {
        TaskService::add_comment(self, args)
    }
}
