//! `tasks-shared.ts`: the review-ready edge, the process stop, the server repo
//! check and the bounded delivery capture.

use std::path::Path;

use serde_json::{json, Value};

use crate::call::{field, str_of, truthy, Call, Detached};
use crate::ports::{PortError, Ports};

/// `ERROR_STATUS`: the status of each `TaskServiceError` code (400 for the rest).
pub fn error_status(code: &str) -> u16 {
    match code {
        "not_found" => 404,
        "invalid_input" | "invalid_transition" => 400,
        "agent_cannot_complete" | "open_subtasks" | "blocks_live_dependent" | "archive_needs_owner_quote" | "review_needs_summary" | "review_unanswered_feedback" | "parked_wait_needs_reason"
        | "review_zone_changed" | "review_needs_preview" | "review_needs_published_branch" | "task_not_yours" | "reopen_needs_human" | "card_moved" | "card_changed"
        | "wait_over" | "already_waiting" => 409,
        "label_forbidden" => 403,
        _ => 400,
    }
}

/// `emitReviewReadyEdge`: the dedicated frame of a card that just ENTERED
/// review and waits on a person. The thread is read only when the edge fires.
pub fn emit_review_ready_edge(
    ports: &dyn Ports,
    project_id: &str,
    task: &Value,
    prev_status: Option<&str>,
    reason: Option<&str>,
    comments: impl FnOnce() -> Result<Value, PortError>,
) -> Result<(), PortError> {
    let entered = str_of(task, "status") == Some("review") && prev_status != Some("review");
    if !entered || !truthy(&ports.awaits_human(task.clone())?) {
        return Ok(());
    }
    // Best effort: a thread read that fails must not swallow the edge.
    let reading = comments().and_then(|c| ports.review_ready_reading(c)).unwrap_or(Value::Null);
    let title = str_of(task, "text").filter(|t| !t.is_empty()).unwrap_or("Task");
    let mut frame = json!({ "type": "task:review-ready", "projectId": project_id, "taskId": task["id"], "taskTitle": title });
    if let Some(reason) = reason.filter(|r| !r.is_empty()) {
        frame["reason"] = json!(reason);
    }
    // ALWAYS present, `null` included: "no question" is not "cannot say".
    frame["question"] = reading.get("question").cloned().unwrap_or(Value::Null);
    frame["isAsk"] = json!(truthy(&reading["isAsk"]));
    ports.broadcast(frame).map(drop)
}

/// `requestCardProcessStop`: the port starts it and returns.
/// A land ticket still in the queue or running.
pub(crate) fn open_ticket(ticket: &Value) -> bool {
    matches!(str_of(ticket, "phase"), Some("queued" | "running"))
}

pub(crate) fn stop_card_processes(call: &Call, card_id: &str) {
    if let Err(error) = call.ports.stop_card_processes(json!(card_id)) {
        eprintln!("[processes] stop after card closure failed for {card_id}: {error}");
    }
}

/// `isServerRepo`: is this repository the one the server runs from?
pub fn is_server_repo(server_root: &Path, repo: &Path) -> bool {
    matches!((repo.canonicalize(), server_root.canonicalize()), (Ok(a), Ok(b)) if a == b)
}

/// Broadcasts the card and, when it just entered review, starts the post-delivery phase.
fn announce_delivery(ports: &dyn Ports, project_id: &str, prev_status: Option<&str>, task: &Value) {
    let _ = ports.broadcast(crate::call::event("task:updated", project_id, task.clone()));
    if str_of(task, "status") == Some("review") && prev_status != Some("review") {
        let _ = ports.after_delivery(json!(project_id), task["id"].clone());
    }
}

/// `captureDelivery` of `tasks-reap.ts`: the snapshot on the edge INTO review,
/// answered with the refreshed row.
pub(crate) fn capture_delivery(ports: &dyn Ports, task: Value, prev_status: Option<&str>) -> Result<Value, PortError> {
    if str_of(&task, "status") != Some("review") || prev_status == Some("review") {
        return Ok(task);
    }
    ports.capture_delivery(task["id"].clone())?;
    refreshed(ports, task)
}

fn refreshed(ports: &dyn Ports, task: Value) -> Result<Value, PortError> {
    let fresh = ports.svc_get(task["id"].clone(), Value::Null)?;
    Ok(Some(&fresh["task"]).filter(|t| !t.is_null()).cloned().unwrap_or(task))
}

/// `captureWithin(captureDelivery(task, prev), ...)` followed by
/// `announceDelivery`: waits at most `ms`, then the card is announced after the reply.
pub(crate) fn capture_within_and_announce(
    call: &mut Call,
    project_id: &str,
    prev_status: Option<String>,
    task: Value,
    ms: Value,
) -> Result<Value, PortError> {
    let entering = str_of(&task, "status") == Some("review") && prev_status.as_deref() != Some("review");
    if entering && !truthy(&call.ports.capture_delivery_within(task["id"].clone(), ms)?) {
        let (project, late, id) = (project_id.to_string(), task.clone(), field(&task, "id"));
        call.later(move |d: &Detached| {
            // Waits for the capture that is still running, then announces.
            let done = d.ports.capture_delivery(json!(id)).and_then(|_| refreshed(&*d.ports, late.clone())).unwrap_or(late);
            announce_delivery(&*d.ports, &project, prev_status.as_deref(), &done);
        });
        return Ok(task);
    }
    let done = if entering { refreshed(&*call.ports, task)? } else { task };
    call.broadcast(crate::call::event("task:updated", project_id, done.clone()))?;
    if str_of(&done, "status") == Some("review") && prev_status.as_deref() != Some("review") {
        // Started, not awaited.
        let _ = call.ports.after_delivery(json!(project_id), done["id"].clone());
    }
    Ok(done)
}

/// A card a fault report joined: both boards learn where it is now.
pub(crate) fn announce_moved(call: &Call, task: &Value, moved_from: Option<&str>) -> Result<(), PortError> {
    if let Some(from) = moved_from {
        call.task_updated(from, task.clone())?;
    }
    call.task_updated(task["projectId"].as_str().unwrap_or(""), task.clone())
}

/// Started, never waited for.
pub(crate) fn teardown_preview(call: &Call, task_id: &str) {
    let _ = call.ports.teardown_preview(json!(task_id));
}
