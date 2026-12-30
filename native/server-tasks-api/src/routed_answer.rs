//! An answer given on the board's card to an agent stopped on its question.

use serde_json::{json, Value};

use crate::call::{str_of, truthy, Call};
use crate::ports::PortError;

/// The person's words of a send-back, handed to the turn that waits for them: a resume would sit behind that very turn.
/// The card as it is after the answer, or `None` when nobody was waiting. A reviewer's send-back is not a person's answer.
pub(crate) fn from_review(call: &Call, signer: &str, origin: &str, (project_id, task_id): (&str, &str), said: Option<&str>) -> Result<Option<Value>, PortError> {
    let Some(said) = said.filter(|s| !s.trim().is_empty()) else { return Ok(None) };
    if signer != call.text("PERSON_SIGNER")? {
        return Ok(None);
    }
    let target = root_or(&bound_root(call, task_id)?, task_id);
    if !truthy(&call.ports.pending_routed_ask(json!(target))?) {
        return Ok(None);
    }
    let may_answer = !truthy(&call.ports.routed_ask_is_confirmation(json!(target))?)
        || !truthy(&call.ports.is_confirm_reply(json!(said))?)
        || truthy(&call.ports.is_person_by_interface(call.headers())?);
    if !may_answer || !truthy(&call.ports.answer_routed_ask(json!(target), json!(said), Value::Null)?["delivered"]) {
        return Ok(None);
    }
    call.comment(json!({ "taskId": task_id, "author": signer, "content": said, "projectId": project_id, "origin": origin }))?;
    let told = call.task(task_id, Some(project_id))?.unwrap_or(Value::Null);
    call.task_updated(project_id, told.clone())?;
    Ok(Some(told))
}

/// `svc.boundRootOf(id)` when there is a dispatcher.
pub(crate) fn bound_root(call: &Call, task_id: &str) -> Result<Value, PortError> {
    if !call.has("dispatcher")? {
        return Ok(Value::Null);
    }
    call.ports.svc_bound_root_of(json!(task_id))
}

pub(crate) fn root_or(root: &Value, task_id: &str) -> String {
    str_of(root, "id").unwrap_or(task_id).to_string()
}
