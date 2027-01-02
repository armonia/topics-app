//! What a picked option does in the person's name: the scheduled jobs it switches on
//! (SCHED-16), listed under it before the click, and the one command it approves
//! (AGENT-PERMIT-01), shown there word for word.

use serde_json::{json, Value};
use topics_server_shared::server::chat_job_enable::{clean_enable_job_ids, jobs_in_answer, switch_note};
use topics_server_shared::server::command_permit::{commands_in_answer, was_drawn, APPROVED_LINE, UNSIGNED_LINE};

use super::jsval::set;
use super::tool_response::QUESTION_LOOKBACK_ROWS;
use super::Answer;
use crate::ports::{RequestInfo, ToolResponsePorts};

/// When the question was asked, from its stored call: never from the client.
fn asked_at(call: Option<&Value>) -> Option<f64> {
    call?["startedAt"].as_f64()
}

/// `GET /api/chat/askable-jobs`.
pub fn askable_jobs<P: ToolResponsePorts>(ports: &P, session_key: Option<&str>, tool_call_id: Option<&str>, ids: Option<&str>) -> Answer {
    let (session_key, tool) = (session_key.unwrap_or(""), tool_call_id.unwrap_or(""));
    if session_key.is_empty() || tool.is_empty() {
        return Answer::error(400, "sessionKey and toolCallId required");
    }
    let ids = clean_enable_job_ids(&json!(ids.unwrap_or("").split(',').collect::<Vec<_>>()));
    let rows = match ports.recent_active_rows(session_key, Some(QUESTION_LOOKBACK_ROWS)) {
        Ok(rows) => rows,
        Err(error) => return Answer::error(500, &error),
    };
    let asked = ports.stored_tool_call(&rows, tool);
    let jobs = match ports.askable_jobs(&ids, asked_at(asked.as_ref())) {
        Some(Ok(jobs)) => jobs,
        Some(Err(error)) => return Answer::error(500, &error),
        None => ids.iter().map(|id| json!({ "jobId": id, "verdict": "not_found" })).collect(),
    };
    Answer::ok(json!({ "jobs": jobs }))
}

/// The answers as they are delivered, and what became of each named job.
pub(super) struct Switched {
    pub answers: Value,
    pub outcomes: Vec<Value>,
}

/// A pick that names jobs switches them on in the person's name, and one that
/// approves a command lets it run once. A command takes the person's own signature:
/// with no key registered, or with the protection switched off, the mark of the
/// interface is something any process here can send. Where a signature can be given the
/// app is told `person_only` and sends the answer again, signed; where none can, and
/// from an agent, an answer is only an answer.
pub(super) fn carry_out_pick<P: ToolResponsePorts>(ports: &P, request: &RequestInfo, session_key: &str, asked: Option<&Value>, picked: &Value, drawn: &Value) -> Result<Switched, Answer> {
    let mut done = Switched { answers: picked.clone(), outcomes: Vec::new() };
    let named = asked.map(|call| jobs_in_answer(&call["args"], picked)).unwrap_or_default();
    let commands = asked.map(|call| commands_in_answer(&call["args"], picked)).unwrap_or_default();
    if named.is_empty() && commands.is_empty() {
        return Ok(done);
    }
    // A signature is good for one reading: it is read first, and covers the jobs too.
    let drawn = commands.iter().any(|(_, approved)| was_drawn(drawn, &approved.command)).then_some(drawn);
    let signed = drawn.is_some() && ports.is_signed_by_person(request);
    if drawn.is_some() && !signed && ports.person_can_sign() && ports.is_person_by_interface(request) {
        return Err(Answer::status(403, ports.person_only_body("approving a command")));
    }
    if !named.is_empty() && !signed && !ports.is_person_for_own_setting(request) {
        if ports.is_person_by_interface(request) {
            return Err(Answer::status(403, ports.person_only_body("switching scheduled jobs on")));
        }
        return Ok(done);
    }
    for jobs in named {
        let outcomes = ports.switch_jobs_on(&jobs.job_ids, asked_at(asked), request).map_err(|error| Answer::error(500, &error))?;
        // Under the answer, so the person and the model both read what happened.
        let said = picked[&jobs.question].as_str().unwrap_or_default();
        set(&mut done.answers, &jobs.question, Some(format!("{said}\n{}", switch_note(&outcomes)).into()));
        done.outcomes.extend(outcomes);
    }
    for (question, approved) in commands {
        let granted = signed && drawn.is_some_and(|drawn| was_drawn(drawn, &approved.command));
        if granted {
            ports.grant_command(session_key, &approved);
        }
        let said = done.answers[&question].as_str().unwrap_or_default();
        let said = format!("{said}\n{}", if granted { APPROVED_LINE } else { UNSIGNED_LINE });
        set(&mut done.answers, &question, Some(said.into()));
    }
    Ok(done)
}
