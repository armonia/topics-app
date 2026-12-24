//! From a request to the handlers, and the hooks the host wires at boot.

use serde_json::{json, Value};

use crate::api::{Outcome, Request, TasksApi};
use crate::call::{reply, str_of, truthy, Call};
use crate::ports::{PortError, Ports};

pub(crate) fn handle(api: &TasksApi, request: &Request) -> Option<Outcome> {
    let mut call = Call::new(api, request);
    let answer = match crate::routes::tasks_router(&mut call) {
        Ok(Some(answer)) => answer,
        Ok(None) => return None,
        // Thrown past every `try` of the router.
        Err(error) => {
            eprintln!("[tasks] {} {}: {error}", request.method, request.path);
            reply(&json!({ "error": error.message }), 500)
        }
    };
    Some(Outcome { reply: answer, after: call.after })
}

/// `setAttemptFinishedListener` of `createTasksRouter`: what a run left behind
/// in its worktree is closed, and the card says how much.
pub(crate) fn attempt_finished(ports: &dyn Ports, attempt: &Value) -> Result<(), PortError> {
    let Some(worktree_id) = str_of(attempt, "worktreeId").filter(|w| !w.is_empty()) else { return Ok(()) };
    let worktree = ports.worktree_get(json!(worktree_id))?;
    let Some(path) = str_of(&worktree, "absPath").filter(|p| !p.is_empty()) else { return Ok(()) };
    let topic_key = str_of(attempt, "topicId").map(|t| format!("topic:{}", crate::call::utf16_head(t, 8)));
    let found = ports.sweep_run_leftovers(json!(path), json!(topic_key))?;
    if found.as_array().is_none_or(Vec::is_empty) {
        return Ok(());
    }
    let said = ports.describe_leftovers(found)?;
    eprintln!("[run-leftovers] {}: {}", str_of(attempt, "taskId").unwrap_or(""), said.as_str().unwrap_or(""));
    ports.svc_add_comment(json!({ "taskId": attempt["taskId"], "author": "system", "kind": "service", "content": said }))?;
    Ok(())
}

/// `onLateDeliveryNote` of the router's task service.
pub(crate) fn late_delivery_note(ports: &dyn Ports, task_id: &str, project_id: &str) -> Result<(), PortError> {
    let noted = ports.svc_get(json!(task_id), json!(project_id))?;
    if truthy(&noted["task"]) {
        ports.broadcast(crate::call::event("task:updated", project_id, noted["task"].clone()))?;
    }
    Ok(())
}
