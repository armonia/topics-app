//! `tasks-guests.ts`: what a guest may do on a shared card.

use serde_json::{json, Value};

use crate::call::{ok, str_of, task_not_found, refuse, Call, Routed};
use crate::patch::js_trim;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum GuestAction {
    Read,
    Comment,
    Edit,
    Run,
    Unsupported,
}

/// `matchGuestTaskAction`: `id_in_path` is the segment as read, still encoded.
pub fn match_guest_task_action(path: &str, id_in_path: &str, method: &str) -> GuestAction {
    let base = format!("/api/tasks/{id_in_path}");
    let at = |suffix: &str| path.strip_prefix(&base) == Some(suffix);
    match method {
        "GET" if at("") => GuestAction::Read,
        "POST" if at("/comments") => GuestAction::Comment,
        "POST" if at("/run") => GuestAction::Run,
        "PATCH" if at("") => GuestAction::Edit,
        _ => GuestAction::Unsupported,
    }
}

fn body_text(call: &mut Call, key: &str) -> String {
    str_of(&call.body(), key).map(js_trim).unwrap_or("").to_string()
}

pub(crate) fn guest_comment(call: &mut Call, task_id: &str, device: &str) -> Routed {
    let content = body_text(call, "content");
    if content.is_empty() {
        return refuse(400, "empty comment", "bad_request");
    }
    let Some(got) = call.get(task_id, None)? else { return task_not_found() };
    let project = got["task"]["projectId"].clone();
    let comment = call.comment(json!({ "taskId": task_id, "author": format!("guest:{device}"), "content": content, "projectId": project }))?;
    let task = call.task(task_id, None)?.unwrap_or_else(|| got["task"].clone());
    call.task_updated(project.as_str().unwrap_or(""), task)?;
    ok(comment)
}

pub(crate) fn guest_edit(call: &mut Call, task_id: &str, device: &str) -> Routed {
    let text = body_text(call, "text");
    if text.is_empty() {
        return refuse(400, "text is required", "bad_request");
    }
    let Some(got) = call.get(task_id, None)? else { return task_not_found() };
    let project: Value = got["task"]["projectId"].clone();
    let task = call.ports.svc_update(json!({
        "taskId": task_id, "actor": "human", "by": format!("guest:{device}"),
        "projectId": project, "patch": { "text": text },
    }))?;
    call.task_updated(project.as_str().unwrap_or(""), task.clone())?;
    ok(task)
}
