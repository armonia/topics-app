//! An answer given on the board's card to an agent stopped on its question.

use serde_json::{json, Value};

use crate::board::Board;
use crate::call::{refuse, str_of, truthy, Call, Routed};
use crate::ports::PortError;

/// The line a press on a question that is over leaves on the card.
pub(crate) fn over_line(why: &str) -> &'static str {
    if why == "superseded" {
        "Non è partito niente: hai risposto a una domanda superata da una più nuova" // allow-italian: line on the card
    } else {
        "Questa domanda ha già avuto risposta: non è partito niente." // allow-italian: line on the card
    }
}

fn thread_of(call: &Call, project_id: &str, task_id: &str) -> Result<Value, PortError> {
    Ok(call.get(task_id, Some(project_id))?.map(|g| g["comments"].clone()).unwrap_or(Value::Null))
}

/// A card's button that names the question it was drawn from (`answerTo`): it runs once, and never after that
/// question is over. Words that press none of the block's buttons go on as they always did.
pub(crate) fn from_question(call: &mut Call, board: &Board, (project_id, task_id): (&str, &str), lands: bool, run: impl FnOnce(&mut Call) -> Routed) -> Routed {
    let body = call.body();
    let Some(answer_to) = str_of(&body, "answerTo").filter(|a| !a.is_empty()) else { return run(call) };
    let said = str_of(&body, "comment").or_else(|| str_of(&body, "said")).unwrap_or("");
    let target = root_or(&bound_root(call, task_id)?, task_id);
    if str_of(&call.ports.pending_routed_ask(json!(target))?, "askId") == Some(answer_to) {
        return run(call);
    }
    let thread = thread_of(call, project_id, task_id)?;
    let api = call.api;
    let why = {
        let _answering = api.answering.lock().unwrap_or_else(|p| p.into_inner());
        let over = call.ports.stale_answer(thread.clone(), json!(answer_to), json!(said), json!(true))?;
        match over.as_str() {
            Some(why) => Some(why.to_string()),
            None => (!api.claimed.lock().unwrap_or_else(|p| p.into_inner()).insert(answer_to.to_string())).then(|| "answered".to_string()),
        }
    };
    if let Some(why) = why {
        // Over an empty thread the rule answers by the words alone: a label the board runs.
        let acts = lands
            || str_of(&body, "decision") == Some("approve")
            || truthy(&call.ports.button_of(thread, json!(answer_to), json!(said))?)
            || call.ports.stale_answer(json!([]), json!(answer_to), json!(said), json!(false))?.is_string();
        if !acts {
            return run(call);
        }
        let line = over_line(&why);
        call.comment(json!({ "taskId": task_id, "author": "system", "content": line, "projectId": project_id, "origin": board.origin, "quiet": true }))?;
        let updated = call.task(task_id, Some(project_id))?.unwrap_or(Value::Null);
        call.task_updated(project_id, updated)?;
        return refuse(409, line, if why == "superseded" { "question_superseded" } else { "question_answered" });
    }
    let out = run(call);
    if !matches!(&out, Ok(Some(reply)) if reply.status < 300) {
        api.claimed.lock().unwrap_or_else(|p| p.into_inner()).remove(answer_to);
        return out;
    }
    // A land leaves only a service row: without the person's words the question would still wait after a restart.
    let after = thread_of(call, project_id, task_id)?;
    if !said.is_empty() && !call.ports.stale_answer(after, json!(answer_to), json!(said), json!(true))?.is_string() {
        call.comment(json!({ "taskId": task_id, "author": board.signer, "content": said, "projectId": project_id, "origin": board.origin }))?;
        let updated = call.task(task_id, Some(project_id))?.unwrap_or(Value::Null);
        call.task_updated(project_id, updated)?;
    }
    out
}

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

/// Whether `content` on this card's thread is a `no-resume` question or one of its buttons.
pub(crate) fn resumes_nobody(call: &mut Call, project_id: &str, task_id: &str, content: &str) -> Result<bool, PortError> {
    if content.trim().is_empty() {
        return Ok(false);
    }
    let comments = call.get(task_id, Some(project_id))?.map(|g| g["comments"].clone()).unwrap_or(Value::Null);
    Ok(truthy(&call.ports.resumes_nobody(comments, json!(content))?))
}

/// A send-back whose words are a button of a `no-resume` question: written on the
/// thread, the card as it is. `None` for any other words.
pub(crate) fn no_resume_button(call: &mut Call, signer: &str, origin: &str, (project_id, task_id): (&str, &str), got: Option<&Value>, said: Option<&str>) -> Result<Option<Value>, PortError> {
    let Some(said) = said.filter(|_| got.is_some_and(|g| str_of(&g["task"], "status") == Some("review"))) else { return Ok(None) };
    if !resumes_nobody(call, project_id, task_id, said)? {
        return Ok(None);
    }
    call.comment(json!({ "taskId": task_id, "author": signer, "content": said, "projectId": project_id, "origin": origin }))?;
    let task = call.task(task_id, Some(project_id))?.unwrap_or(Value::Null);
    call.task_updated(project_id, task.clone())?;
    Ok(Some(task))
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
