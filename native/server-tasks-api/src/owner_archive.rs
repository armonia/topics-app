//! What the owner asked for is quoted by an agent that takes it down
//! (KANBAN-OWNER-ARCHIVE-01). Twin of the owner check of `tasks-board.ts`: an
//! archive or a merge refuses a note that quotes none of the owner's words,
//! before any effect. A machine's cause and a person from the interface are not
//! asked for a quote.

use serde_json::{json, Value};

use crate::call::{str_of, truthy, Call};
use crate::patch::js_trim;
use crate::ports::PortError;

/// `archiveNoteOf`: the `note` of the JSON body, or `?note=` for a DELETE that carries no body.
fn archive_note(call: &mut Call) -> String {
    let body = call.body();
    let from_body = str_of(&body, "note").map(js_trim).filter(|n| !n.is_empty()).map(str::to_string);
    let note = from_body.or_else(|| call.req.param("note").map(|s| s.to_string())).unwrap_or_default();
    js_trim(&note).to_string()
}

/// The note of an archive, checked before any effect. Returns the note.
pub(crate) fn check_archive(call: &mut Call, task_id: &str, with_children: bool, cause: &str) -> Result<String, PortError> {
    let note = archive_note(call);
    let exempt = cause != "user" || truthy(&call.ports.is_person_by_interface(call.headers())?);
    if !exempt {
        call.ports.svc_check_archive_owner_quote(json!({ "taskId": task_id, "withChildren": with_children, "note": note }))?;
    }
    Ok(note)
}

/// The note of a merge, checked before any effect. Returns the note.
pub(crate) fn check_merge(call: &mut Call, task_id: &str, body: &Value) -> Result<String, PortError> {
    let note = js_trim(str_of(body, "note").unwrap_or("")).to_string();
    if !truthy(&call.ports.is_person_by_interface(call.headers())?) {
        call.ports.svc_check_archive_owner_quote(json!({ "taskId": task_id, "withChildren": false, "note": note }))?;
    }
    Ok(note)
}

/// The `archiveGate` of a board action: the note of the body and whether the caller is
/// exempt from the quote (a person from the interface). Read before the action runs.
pub(crate) fn board_gate(call: &mut Call, body: &Value) -> Result<Value, PortError> {
    let note = js_trim(str_of(body, "note").unwrap_or("")).to_string();
    let exempt = truthy(&call.ports.is_person_by_interface(call.headers())?);
    Ok(json!({ "note": note, "exempt": exempt }))
}

/// The note as the card's comment, when it has one.
pub(crate) fn post_note(call: &Call, task_id: &str, project_id: &str, signer: &str, note: &str) -> Result<(), PortError> {
    if !note.is_empty() {
        call.comment(json!({ "taskId": task_id, "projectId": project_id, "author": signer, "content": note }))?;
    }
    Ok(())
}
