//! `GET /api/chat/approvable-cards` and `POST /api/chat/tool-response`.

use std::sync::Arc;

use serde_json::{json, Value};

use super::jsval::{self, set, truthy};
use super::Answer;
use crate::ports::{AnswerBinding, RequestInfo, ToolResponsePorts};
use topics_server_shared::shared::chat_job_enable::{clean_enable_job_ids, jobs_in_answer, switch_note};

/// How far back an answer looks for its question when the short window misses it.
const QUESTION_LOOKBACK_ROWS: u32 = 400;

pub fn approvable_cards<P: ToolResponsePorts>(ports: &P, session_key: Option<&str>, ids: Option<&str>) -> Answer {
    let session_key = session_key.unwrap_or("");
    let ids: Vec<String> = ids.unwrap_or("").split(',').map(str::to_string).collect();
    let ids = ports.clean_approve_task_ids(&ids);
    if session_key.is_empty() {
        return Answer::error(400, "sessionKey required");
    }
    let cards = ports.approvable_cards(session_key, &ids).unwrap_or_else(|| {
        Value::Array(ids.iter().map(|id| json!({ "taskId": id, "verdict": "not_found" })).collect())
    });
    Answer::ok(json!({ "cards": cards }))
}

/// Writes on the row that carries the tool, by id; never "the last row".
fn patch_tool_row<P: ToolResponsePorts>(ports: &P, sk: &str, tool: &str, row: Option<&str>, patch: Value) {
    if let Some(row) = row {
        ports.update_tool_call_fields(sk, tool, patch.clone(), row);
        ports.patch_live_tool(sk, tool, patch);
    }
}

fn frame(kind: &str, sk: &str, topic: Option<&Value>, tool: &str) -> Value {
    let mut frame = json!({ "type": kind, "sessionKey": sk });
    set(&mut frame, "topicId", topic.and_then(|t| t.get("id").cloned()));
    set(&mut frame, "toolCallId", Some(tool.into()));
    frame
}

/// An answer whose asker is gone reaches the model as the next user message.
struct Late {
    sk: String,
    tool: String,
    row: Option<String>,
    topic: Option<Value>,
    asked: Option<Value>,
    normalised: Value,
}

fn deliver_as_message<P: ToolResponsePorts>(ports: &P, late: &Late, answers: Value) {
    let mut queued = late.normalised.clone();
    set(&mut queued, "answers", Some(answers.clone()));
    if let Some(row) = &late.row {
        let patch = json!({ "status": "success", "userResponse": queued, "answerRelay": "queued" });
        ports.queue_owed_answer(&late.sk, &late.tool, row, patch);
    }
    let mut update = frame("stream:tool_update", &late.sk, late.topic.as_ref(), &late.tool);
    set(&mut update, "status", Some("success".into()));
    set(&mut update, "userResponse", Some(queued));
    set(&mut update, "answerRelay", Some("queued".into()));
    ports.broadcast(update);
    let texts = ports.question_texts(late.asked.as_ref().unwrap_or(&Value::Null));
    ports.enqueue_answer(json!({
        "sessionKey": late.sk,
        "toolCallId": late.tool,
        "rowId": late.row,
        "content": ports.answer_as_next_message(texts, &answers),
    }));
}

/// A person's answer that names cards is their ok on them. Best effort.
async fn approve_named_cards<P: ToolResponsePorts>(
    ports: &P,
    request: &RequestInfo,
    sk: &str,
    topic: Option<&Value>,
    asked: Option<&Value>,
    answers: &Value,
) -> Vec<Value> {
    let Some(asked) = asked else { return Vec::new() };
    if !ports.can_approve_cards() || !ports.is_person_by_interface(request) {
        return Vec::new();
    }
    let mut outcomes = Vec::new();
    for approval in ports.approvals_in_answer(&asked["args"], answers) {
        let name = topic.and_then(|t| t["name"].as_str());
        let ask = json!({ "taskId": approval["taskId"], "content": ports.approval_comment(&approval, name), "sessionKey": sk });
        outcomes.push(match ports.approve_card_as_person(ask).await {
            Ok(outcome) => outcome,
            Err(reason) => json!({ "taskId": approval["taskId"], "outcome": "held", "reason": reason }),
        });
    }
    outcomes
}

fn with_switches(mut body: Value, switches: Vec<Value>) -> Value {
    if !switches.is_empty() {
        set(&mut body, "jobSwitches", Some(switches.into()));
    }
    body
}

fn with_approvals(mut body: Value, approvals: Vec<Value>) -> Answer {
    if !approvals.is_empty() {
        set(&mut body, "cardApprovals", Some(approvals.into()));
    }
    Answer::ok(body)
}

/// The jobs a question card shows, before anything is clicked.
pub fn askable_jobs<P: ToolResponsePorts>(ports: &P, session_key: Option<&str>, tool_call_id: Option<&str>, ids: Option<&str>) -> Answer {
    let (Some(sk), Some(tool)) = (session_key.filter(|s| !s.is_empty()), tool_call_id.filter(|s| !s.is_empty())) else {
        return Answer::error(400, "sessionKey and toolCallId required");
    };
    let ids = clean_enable_job_ids(&ids.unwrap_or("").split(',').collect::<Vec<_>>().into());
    let rows = ports.recent_active_rows(sk, Some(QUESTION_LOOKBACK_ROWS)).unwrap_or_default();
    let asked_at = ports.stored_tool_call(&rows, tool).and_then(|c| started_at(&c));
    let jobs = ports.look_jobs(&ids, asked_at).unwrap_or_else(|| ids.iter().map(|id| json!({ "jobId": id, "verdict": "not_found" })).collect());
    Answer::ok(json!({ "jobs": jobs }))
}

fn started_at(call: &Value) -> Option<i64> {
    call["startedAt"].as_i64().or_else(|| call["startedAt"].as_f64().map(|t| t as i64))
}

/// Resume a paused question or elicitation. `body` is the parsed JSON, `Null` when unreadable.
///
/// Stricter than Bun on one point: a `sessionKey` or `toolCallId` that is not a string is a 400.
pub async fn tool_response<P: ToolResponsePorts>(ports: Arc<P>, request: &RequestInfo, body: &Value) -> Answer {
    let p = &*ports;
    let text = |key: &str| body.get(key).and_then(Value::as_str).filter(|s| !s.is_empty());
    let response = body.get("response").unwrap_or(&Value::Null);
    let kind = response.get("kind").and_then(Value::as_str);
    let (Some(sk), Some(tool), true, Some(kind)) = (text("sessionKey"), text("toolCallId"), truthy(response), kind) else {
        return Answer::error(400, "sessionKey, toolCallId, and response{kind,...} required");
    };
    // The global coordinator exposes no approval or elicitation tools.
    if p.is_global_orchestrator_session(sk) {
        return Answer::status(403, json!({ "error": "the global coordinator does not accept generic tool responses", "code": "orchestrator_topic_invariant" }));
    }
    let questions = kind == "questions";
    let submitted_at = || topics_server_core::js::iso_time(p.now_ms());
    let answers_or_empty = || response.get("answers").filter(|a| truthy(a)).cloned().unwrap_or_else(|| json!({}));

    // The saving-phase panel has no turn and no asker.
    if questions {
        if let Some(choice) = p.saving_hold_answer(sk, tool, &answers_or_empty()) {
            let Some(choice) = choice.filter(truthy) else {
                return Answer::status(400, json!({ "error": "The answer names neither button of this question.", "code": "saving_answer_unknown" }));
            };
            return Answer::ok(json!({ "ok": true, "submittedAt": submitted_at(), "deliveredAs": "saving-hold", "choice": choice }));
        }
    }

    // A short window, and further back only when a question is not in it.
    let rows = match p.recent_active_rows(sk, None) {
        Ok(rows) if !questions || p.row_carrying_tool(&rows, tool).is_some() => rows,
        Ok(_) => p.recent_active_rows(sk, Some(QUESTION_LOOKBACK_ROWS)).unwrap_or_default(),
        Err(_) => Vec::new(),
    };
    let ask_row = if questions { p.row_carrying_ask(&rows, tool) } else { None };
    let tool_row = p.row_carrying_tool(&rows, tool);
    let tool_row = tool_row.as_deref().filter(|r| !r.is_empty());

    // Confirming a mail or a Google write is one click from the interface, never an agent's.
    let confirms = questions
        && p.answers_confirm(&response["answers"])
        && (tool_row.is_some()
            && p.stored_tool_call(&rows, tool).is_some_and(|c| p.is_outbound_confirmation_tool(c["name"].as_str().unwrap_or("")))
            || p.outbound_hold_of_session(sk));
    if confirms && !p.is_person_by_interface(request) {
        return Answer::status(403, p.person_only_body("confirming a mail or a Google write"));
    }
    let patch = |value: Value| patch_tool_row(p, sk, tool, tool_row, value);

    // A send confirmation whose turn died with the server is sent from the register.
    if questions && tool_row.is_some() && !p.ask_still_polled(sk) {
        let answers = answers_or_empty();
        let entry = jsval::entries(&answers).into_iter().find_map(|(k, v)| v.as_str().map(|v| (k, v.to_string())));
        let said = entry.as_ref().map(|(_, v)| v.as_str());
        let asked: Vec<String> = entry.iter().map(|(k, _)| k.clone()).collect();
        match p.answer_mail_from_chat(sk, tool, &asked, said.unwrap_or("")).as_str() {
            "empty" => return Answer::status(400, json!({ "error": "The answer carries no text. Nothing was sent.", "code": "mail_answer_empty" })),
            "settled" => return Answer::ok(json!({ "ok": true, "deliveredAs": "register" })),
            "mismatch" => {
                return Answer::status(409, json!({ "error": "This confirmation is about another message than the one waiting. Nothing was sent.", "code": "mail_question_mismatch" }))
            }
            "answered" if said.is_some() => {
                let at = submitted_at();
                let answered = json!({ "kind": "questions", "answers": answers, "submittedAt": at });
                patch(json!({ "status": "success", "userResponse": answered }));
                let mut update = frame("stream:tool_update", sk, p.topic_by_session_key(sk).as_ref(), tool);
                set(&mut update, "status", Some("success".into()));
                set(&mut update, "userResponse", Some(answered));
                p.broadcast(update);
                return Answer::ok(json!({ "ok": true, "submittedAt": at, "deliveredAs": "register" }));
            }
            _ => {}
        }
    }

    let normalised_questions = |at: &str| {
        let mut n = json!({ "kind": "questions", "answers": answers_or_empty() });
        set(&mut n, "metadata", response.get("metadata").cloned());
        set(&mut n, "submittedAt", Some(at.into()));
        n
    };

    if questions && (p.has_pending_ask(sk) || ask_row.is_some()) {
        // The answer names its question: the click is bound to the panel's id.
        let asked = ask_row.as_ref().and_then(|_| p.stored_tool_call(&rows, tool));
        let open = p.open_ask_identity(sk);
        let leg_call = open
            .as_ref()
            .filter(|o| !truthy(&o["toolCallId"]))
            .and_then(|o| p.live_question_call_id(&rows, &o["questions"]));
        let route = p.route_answer(json!({ "toolCallId": tool, "clicked": asked, "open": open, "legCallId": leg_call }));
        if route == "not-current" {
            return Answer::status(409, json!({ "error": p.ask_not_current_line(), "code": "ask_not_current" }));
        }
        // Switching a scheduled job on is the person's: an agent's click is refused.
        let picked = answers_or_empty();
        let switches = asked.as_ref().map(|a| jobs_in_answer(&a["args"], &picked)).unwrap_or_default();
        let own = !switches.is_empty() && p.is_person_for_own_setting(request);
        if !switches.is_empty() && !own && p.is_person_by_interface(request) {
            return Answer::status(403, p.person_only_body("switching scheduled jobs on"));
        }
        let mut answers = picked.clone();
        let mut job_switches = Vec::new();
        if own {
            let author = p.signer_author(request);
            let asked_at = asked.as_ref().and_then(started_at);
            for (question, ids) in &switches {
                let outcomes = p.switch_jobs(ids, asked_at, &author);
                let said = picked[question.as_str()].as_str().unwrap_or_default();
                answers[question.as_str()] = format!("{said}\n{}", switch_note(&outcomes)).into();
                job_switches.extend(outcomes);
            }
        }
        let at = submitted_at();
        let mut normalised = normalised_questions(&at);
        normalised["answers"] = answers.clone();
        let topic = p.topic_by_session_key(sk);
        let late = Late {
            sk: sk.to_string(),
            tool: tool.to_string(),
            row: tool_row.map(str::to_string),
            topic: topic.clone(),
            asked: asked.clone(),
            normalised: normalised.clone(),
        };
        if route == "message" {
            deliver_as_message(p, &late, answers.clone());
            let approvals = approve_named_cards(p, request, sk, topic.as_ref(), asked.as_ref(), &answers).await;
            return with_approvals(with_switches(json!({ "ok": true, "submittedAt": at, "deliveredAs": "message" }), job_switches), approvals);
        }
        let unclaimed = Arc::clone(&ports);
        let binding = AnswerBinding {
            tool_call_id: tool.to_string(),
            questions: asked.as_ref().map(|a| p.question_texts(a)),
            on_unclaimed: Box::new(move |answers| deliver_as_message(&*unclaimed, &late, answers)),
        };
        p.deliver_answer(sk, answers.clone(), binding);
        // A reattach replay must not reopen an answered panel.
        p.clear_pending_input(topic.as_ref(), sk, tool);
        patch(json!({ "status": "running", "userResponse": normalised }));
        let mut update = frame("stream:tool_update", sk, topic.as_ref(), tool);
        set(&mut update, "status", Some("running".into()));
        set(&mut update, "userResponse", Some(normalised));
        p.broadcast(update);
        let approvals = approve_named_cards(p, request, sk, topic.as_ref(), asked.as_ref(), &answers).await;
        return with_approvals(with_switches(json!({ "ok": true, "submittedAt": at }), job_switches), approvals);
    }

    // A plan approval: the turn is over, only the answer is recorded.
    if questions && p.is_plan_approval_answer(response) {
        let at = submitted_at();
        let topic = p.topic_by_session_key(sk);
        let mut answered = response.clone();
        set(&mut answered, "submittedAt", Some(at.clone().into()));
        patch(json!({ "status": "success", "userResponse": answered }));
        let mut update = frame("stream:tool_update", sk, topic.as_ref(), tool);
        set(&mut update, "status", Some("success".into()));
        set(&mut update, "userResponse", Some(answered));
        p.broadcast(update);
        return Answer::ok(json!({ "ok": true, "submittedAt": at }));
    }

    let topic = p.topic_by_session_key(sk);
    let provider = p.provider_of(topic.as_ref());
    let fail = |message: &str| {
        patch(json!({ "status": "error", "error": message }));
        let mut result = frame("stream:tool_result", sk, topic.as_ref(), tool);
        set(&mut result, "status", Some("error".into()));
        set(&mut result, "error", Some(message.into()));
        p.broadcast(result);
    };
    if !provider.connected || !provider.can_resume {
        let message = if provider.can_resume {
            format!("provider {} is not connected", provider.name)
        } else {
            format!("provider {} does not support user input", provider.name)
        };
        fail(&message);
        return Answer::error(503, &message);
    }

    let at = submitted_at();
    let normalised = match kind {
        "questions" => normalised_questions(&at),
        "elicitation" => {
            let mut n = json!({ "kind": "elicitation" });
            set(&mut n, "value", response.get("value").cloned());
            set(&mut n, "submittedAt", Some(at.clone().into()));
            n
        }
        "raw" => {
            let raw = response.get("text").filter(|t| !t.is_null()).map(jsval::string).unwrap_or_default();
            json!({ "kind": "raw", "text": raw, "submittedAt": at })
        }
        other => return Answer::error(400, &format!("unsupported response kind: {other}")),
    };
    if let Err(message) = p.resume_with_tool_response(topic.as_ref(), sk, tool, normalised.clone()).await {
        fail(&message);
        // 404 when the question was already answered.
        let status = if message.to_ascii_lowercase().contains("no pending input") { 404 } else { 502 };
        return Answer::error(status, &message);
    }
    patch(json!({ "status": "running", "userResponse": normalised }));
    let mut update = frame("stream:tool_update", sk, topic.as_ref(), tool);
    set(&mut update, "status", Some("running".into()));
    set(&mut update, "userResponse", Some(normalised));
    p.broadcast(update);
    Answer::ok(json!({ "ok": true, "submittedAt": at }))
}
