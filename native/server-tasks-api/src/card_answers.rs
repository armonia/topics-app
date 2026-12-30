//! The answers to what a card asks while its agent works (`server/services/card-answers.ts`), all of them in one call.
//! They are written on the question's row first and stay owed until the agent's chat holds them.

use serde_json::{json, Value};

use crate::board::{requeue_unbound_reject, Board};
use crate::call::{ok, reply, str_of, truthy, Call, Routed};
use crate::ports::PortError;

pub(crate) fn answer(call: &mut Call, board: &Board, project_id: &str, task_id: &str) -> Routed {
    // Only the interface signs as a person: an agent cannot answer in their place.
    if board.signer != call.text("PERSON_SIGNER")? {
        return refused(403, "agent_answer_refused", "only a person answers a question asked to them");
    }
    let given = call.body()["answers"].clone();
    call.tried(|call| {
        if !truthy(&call.ports.answers_are_given(given.clone())?) {
            return refused(400, "bad_answers", "answers must be a list of { id, answer }, each with its words");
        }
        let Some(card) = call.task(task_id, Some(project_id))? else { return refused(404, "not_found", "task not found") };
        let asked = call.ports.svc_questions_answered(json!(task_id), given.clone())?;
        let closed = || refused(409, "question_closed", "this question is no longer open on the card: it was withdrawn or already answered. Nothing was sent.");
        let Some(asked) = asked.as_array() else { return closed() };
        let words = |g: &Value| str_of(g, "answer").unwrap_or_default().trim().to_owned();
        // The answer it already has is no news: a node that took it and lost the reply is handed it again.
        let pairs: Vec<(&Value, &Value)> =
            asked.iter().zip(given.as_array().into_iter().flatten()).filter(|(q, g)| str_of(q, "before") != Some(words(g).as_str())).collect();
        if pairs.is_empty() {
            return ok(card);
        }
        // A changed answer shows what it was.
        let line = |(q, g): &(&Value, &Value)| {
            let was = str_of(q, "before").map_or_else(String::new, |before| format!("~~{before}~~ "));
            format!("{} → {was}{}", str_of(q, "question").unwrap_or_default(), words(g))
        };
        let lines: Vec<String> = pairs.iter().map(line).collect();
        let given = Value::Array(pairs.iter().map(|(_, g)| (*g).clone()).collect());
        // The rows first: of two devices answering together the second is refused, and leaves no line in the thread.
        let comment_id = call.ports.svc_record_answers(json!(task_id), given.clone())?;
        if comment_id.is_null() {
            return closed();
        }
        // An annotation for whoever reads the thread: the answer travels on its own row, and a plain comment would also
        // stop a run on a node to start it over.
        call.comment(json!({
            "id": comment_id, "taskId": task_id, "author": board.signer, "projectId": project_id, "origin": board.origin, "content": lines.join("\n"), "quiet": true,
        }))?;
        let mut task = call.task(task_id, Some(project_id))?.unwrap_or(card);
        if str_of(&task, "status") == Some("review") {
            task = call.ports.svc_review_decision(json!({
                "taskId": task_id, "by": board.signer, "decision": "reject", "projectId": project_id, "origin": board.origin,
            }))?;
            // The bounce cap can refuse: the card stays in review and the answer stays owed.
            let back = str_of(&task, "status") == Some("in_progress");
            if back && (truthy(&call.ports.is_node_card(task.clone())?) || !truthy(&task["assignedTopicId"])) {
                requeue_unbound_reject(call, board, task_id, project_id)?;
                return ok(call.task(task_id, Some(project_id))?.unwrap_or(task));
            }
        }
        call.task_updated(project_id, task.clone())?;
        if str_of(&task, "status") == Some("in_progress") && call.has("dispatcher")? {
            call.ports.dispatcher_deliver_answers(json!(task_id))?;
        }
        ok(task)
    })
}

fn refused(code: u16, name: &str, why: &str) -> Result<Option<crate::api::Reply>, PortError> {
    Ok(Some(reply(&json!({ "error": why, "code": name }), code)))
}
