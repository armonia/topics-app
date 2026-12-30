//! Services around one card: news of its outcome, approvals, pull requests,
//! spend ceiling, stuck cards, its worktree.
//!
//! What they need from the board service goes through [`CardService`], which
//! [`TaskService`] implements.

pub mod branches;
pub mod channel_origin;
pub mod chat_approval;
pub mod close_handoff;
pub mod live_weight;
pub mod origin_notice;
pub mod outcome_news;
pub mod outcome_registry;
pub mod outcome_wake;
pub mod pull_request;
pub mod spend_cap;
pub mod step_owners;
pub mod stuck;
pub mod task_id_prefix;
pub mod text;
mod usage_words;
pub mod wake;
pub mod workflow;
pub mod worktree_discard;
pub mod worktree_of;

use crate::api::{AddCommentArgs, ListTasksInput, Result, Task, TaskComment, TaskService, UpdateArgs};
use crate::ports::CardPorts;

/// The part of the board service these modules call.
pub trait CardService {
    fn get(&self, task_id: &str, project_id: Option<&str>) -> Result<Option<(Task, Vec<TaskComment>)>>;
    fn list(&self, input: &ListTasksInput) -> Result<Vec<Task>>;
    fn update(&self, args: &UpdateArgs) -> Result<Task>;
    fn add_comment(&self, args: &AddCommentArgs) -> Result<TaskComment>;
}

impl CardService for TaskService<'_> {
    fn get(&self, task_id: &str, project_id: Option<&str>) -> Result<Option<(Task, Vec<TaskComment>)>> {
        Ok(TaskService::get(self, task_id, project_id)?.map(|d| (d.task, d.comments)))
    }
    fn list(&self, input: &ListTasksInput) -> Result<Vec<Task>> {
        TaskService::list(self, input)
    }
    fn update(&self, args: &UpdateArgs) -> Result<Task> {
        TaskService::update(self, args)
    }
    fn add_comment(&self, args: &AddCommentArgs) -> Result<TaskComment> {
        TaskService::add_comment(self, args)
    }
}

/// `isNodeCard`: the card's agent lives on a paired computer.
pub fn is_node_card(ports: &dyn CardPorts, machine_id: Option<&str>) -> bool {
    let Some(machine) = machine_id.filter(|m| !m.is_empty()) else { return false };
    let Ok(Some(local)) = ports.local_machine_id() else { return false };
    if machine == local {
        return false;
    }
    matches!(ports.machine_base_url(machine), Ok(Some(url)) if !url.is_empty())
}

/// `createDelegatedBoardDelete`: the tasks router asked to delete a card,
/// keeping its remote branch.
pub fn delegated_board_delete(ports: &dyn CardPorts, project_id: &str, task_id: &str) -> serde_json::Value {
    ports.delegated_delete(&format!("/api/boards/{project_id}/tasks/{task_id}?keepRemote=1"))
}
