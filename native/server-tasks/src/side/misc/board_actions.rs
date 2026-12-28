//! `server/services/board-actions.ts`: the reserved replies the board executes
//! itself instead of handing them to an agent.

use serde_json::{json, Value};

use super::CardWrites;
use crate::api::*;
use crate::ports::WritePorts;
use crate::pure::board_parking as labels;
use crate::service::core::parked_children_in;
use crate::service::owner_request::check_archive_owner_quote;

/// What the route answers when the reply was a board action.
#[derive(Debug, Clone)]
pub struct ActionReply {
    pub status: u16,
    pub body: Value,
}

fn reply(status: u16, body: Value) -> Result<Option<ActionReply>> {
    Ok(Some(ActionReply { status, body }))
}

fn to_json(value: &impl serde::Serialize) -> Result<Value> {
    serde_json::to_value(value).map_err(|e| TaskError::new("internal", e.to_string()))
}

/// The card and every descendant, each once.
fn descendants(svc: &dyn CardWrites, id: &str, seen: &mut Vec<String>) -> Result<()> {
    if seen.iter().any(|s| s == id) {
        return Ok(());
    }
    seen.push(id.to_string());
    for child in svc.get(id, None)?.map(|d| d.children).unwrap_or_default() {
        descendants(svc, &child.id, seen)?;
    }
    Ok(())
}

/// `force` is the request's field as it arrived. `None`: not a board action.
#[allow(clippy::too_many_arguments)]
pub fn intercept_board_action(
    svc: &dyn CardWrites,
    db: &topics_server_core::rusqlite::Connection,
    ports: &dyn WritePorts,
    by: &str,
    project_id: &str,
    task_id: &str,
    text: Option<&str>,
    force: &Value,
    archive_gate: &Value,
) -> Result<Option<ActionReply>> {
    let updated = |task: &Value| json!({ "type": "task:updated", "projectId": project_id, "task": task });
    if labels::is_take_over_parked_label(text) {
        let patch = UpdateTaskPatch { status: Some("in_progress".into()), assigned_to: Some(Some(by.into())), ..Default::default() };
        let taken = svc.update(&UpdateArgs { task_id: task_id.into(), actor: Actor::Human, by: by.into(), patch, ..Default::default() })?;
        let taken = to_json(&taken)?;
        ports.board_broadcast(updated(&taken));
        return reply(200, taken);
    }
    let requeue = labels::is_requeue_parked_label(text);
    let promote = labels::is_promote_parked_label(text);
    if requeue || promote || labels::is_archive_parked_label(text) {
        let decision = if requeue { "requeue" } else if promote { "promote" } else { "archive" };
        let archive = decision == "archive";
        // Read before archiving: the archived rows leave `children`.
        let mut subtrees: Vec<(String, Vec<String>)> = Vec::new();
        if archive {
            for child in svc.get(task_id, None)?.map(|d| d.children).unwrap_or_default() {
                let mut ids = Vec::new();
                descendants(svc, &child.id, &mut ids)?;
                subtrees.push((child.id, ids));
            }
        }
        // KANBAN-OWNER-ARCHIVE-01: the gate `{ note, exempt }` of the request, checked for
        // every parked child before the service writes anything. Null = no check (tests).
        let note = archive_gate["note"].as_str().unwrap_or("").to_string();
        if archive && !archive_gate.is_null() && archive_gate["exempt"] != json!(true) {
            for child in parked_children_in(db, task_id)? {
                check_archive_owner_quote(db, &child.id, true, &note)?;
            }
        }
        // The service checks each child again, before its first write, with the same note.
        let gate_note = (archive && !archive_gate.is_null() && archive_gate["exempt"] != json!(true)).then_some(note.as_str());
        let outcome = svc.resolve_parked_children(task_id, decision, by, gate_note)?;
        let Some(outcome) = outcome else {
            return reply(409, json!({
                "error": "questo task non ha più sottotask parcheggiati: la domanda è già stata risolta",
                "code": "no_parked_children",
            }));
        };
        // The note of an archive that passed is the comment of each card it took down.
        if archive && !archive_gate.is_null() && !note.is_empty() {
            for child in outcome["children"].as_array().cloned().unwrap_or_default() {
                let content = note.clone();
                svc.add_comment(&AddCommentArgs { task_id: child["id"].as_str().unwrap_or_default().to_string(), author: by.into(), content, ..Default::default() })?;
            }
        }
        let task = outcome["task"].clone();
        let children = outcome["children"].as_array().cloned().unwrap_or_default();
        ports.board_broadcast(updated(&task));
        for child in &children {
            ports.board_broadcast(updated(child));
        }
        let id_of = |c: &Value| c["id"].as_str().unwrap_or_default().to_string();
        if archive {
            for child in &children {
                let torn = ports.teardown_task_browser_state(&id_of(child));
                ports.board_broadcast(json!({ "type": "task:deleted", "projectId": project_id, "taskId": child["id"], "taskIds": torn }));
            }
            for child in &children {
                let id = id_of(child);
                let ids = subtrees.iter().find(|(c, _)| *c == id).map(|(_, ids)| ids.clone()).unwrap_or_else(|| vec![id]);
                for archived in ids {
                    ports.stop_card_processes(&archived);
                }
            }
        }
        if task["status"] == "todo" {
            ports.on_enter_todo(project_id, task_id);
        }
        if decision == "promote" {
            for child in children.iter().filter(|c| c["status"] == "todo") {
                ports.on_enter_todo(project_id, &id_of(child));
            }
        }
        return reply(200, task);
    }
    if labels::is_land_action_label(text) {
        let gated = ports.gate_land_action(db, project_id, task_id, force);
        if let Some(response) = gated.get("response").filter(|r| !r.is_null()) {
            let status = response["status"].as_u64().and_then(|s| u16::try_from(s).ok()).unwrap_or(500);
            return reply(status, response["body"].clone());
        }
        let ticket = ports.enqueue_land(project_id, task_id, gated["force"].as_bool() == Some(true), by);
        let mut queued = match svc.get(task_id, Some(project_id))? {
            Some(detail) => to_json(&detail.task)?,
            None => gated["task"].clone(),
        };
        if let Some(map) = queued.as_object_mut() {
            map.insert("landing".into(), ticket);
            if let Some(warning) = gated.get("warning").filter(|w| !w.is_null() && w.as_str() != Some("")) {
                map.insert("approvalWarning".into(), warning.clone());
            }
        }
        return reply(202, queued);
    }
    Ok(None)
}
