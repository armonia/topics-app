//! The helpers of `chat.ts` that the whole turn uses: activity, attention, the
//! questions a new message supersedes, and the cleanup of a crashed turn.

use serde_json::{json, Value};
use topics_server_core::js::{iso_time, now_ms};

use super::{js, obj};
use crate::ports::IntakePort;

fn topic_id(topic: &Value) -> String {
    js::display_opt(topic.get("id"))
}

pub fn bump_topic_activity(port: &impl IntakePort, topic: &Value) {
    let id = topic_id(topic);
    if port.is_side_question_topic(&id) {
        return;
    }
    if let Some(fresh) = port.touch_topic_activity(&id, &iso_time(now_ms())) {
        port.broadcast_all(json!({ "type": "topic:updated", "topic": fresh }));
    }
}

/// The unread goes up only for a turn that left a visible message.
pub fn finalize_turn_activity(port: &impl IntakePort, topic: &Value, visible: bool) {
    let id = topic_id(topic);
    if port.is_side_question_topic(&id) {
        return;
    }
    bump_topic_activity(port, topic);
    if visible {
        port.update_unread_count(&id);
    }
}

pub fn start_turn_attention(port: &impl IntakePort, topic: Option<&Value>, board_agent: bool) {
    let Some(topic) = topic else { return };
    let id = topic_id(topic);
    if !port.is_side_question_topic(&id) {
        port.attention_turn_started(&id, board_agent, js::truthy(&topic["archived"]));
    }
}

/// `frame` holds the fields of the `stream:end` (`dispatched` already the board's).
pub fn end_turn_attention(port: &impl IntakePort, topic: Option<&Value>, frame: &Value, background: Option<Value>, preview: Option<&str>) {
    let Some(topic) = topic else { return };
    let id = topic_id(topic);
    if port.is_side_question_topic(&id) {
        return;
    }
    let verdict = port.classify_turn_end(&obj(vec![
        ("completed", frame.get("completed").cloned()),
        ("reason", frame.get("reason").cloned()),
        ("error", frame.get("error").cloned()),
        ("stopCause", frame.get("stopCause").cloned()),
        ("stopReason", frame.get("stopReason").cloned()),
        ("dispatched", frame.get("dispatched").cloned()),
        ("discarded", Some(Value::Bool(js::truthy(&frame["discardedMessageId"])))),
    ]));
    let detail = match &verdict["detail"] {
        Value::Null => preview
            .filter(|p| !p.is_empty())
            .and_then(|p| js::trim(p).split('\n').find(|l| !js::trim(l).is_empty()))
            .map_or(Value::Null, |l| Value::from(js::slice(l, 140))),
        said => said.clone(),
    };
    port.attention_turn_ended(&id, obj(vec![
        ("turnId", Some(frame["messageId"].clone())),
        ("outcome", verdict.get("outcome").cloned()),
        ("detail", Some(detail)),
        ("resumes", verdict.get("resumes").cloned()),
        ("background", background.filter(js::truthy)),
    ]));
}

/// What the chat waits on as its turn ends: `{tasks, count, kinds}`.
pub fn background_for_attention(port: &impl IntakePort, provider: &str, key: &str, own_wake: Option<&str>) -> Option<Value> {
    let own = port.background_of(provider, key);
    let command = port.command_wake_state(key, own_wake);
    let subagent = port.subagent_wake_state(key);
    let external = port.external_waits(key);
    let folded = |mut work: Value| {
        work["tasks"] = port.with_external_waits(work["tasks"].take(), &external);
        work
    };
    if command == "none" && subagent == "none" {
        return match own {
            Some(work) => Some(folded(work)),
            None if external.as_object().is_some_and(|m| !m.is_empty()) => Some(json!({ "tasks": external, "count": 0, "kinds": [] })),
            None => None,
        };
    }
    let at = iso_time(now_ms());
    let mut work = own.unwrap_or_else(|| json!({ "tasks": {} }));
    let with_command = port.with_command_task(work["tasks"].take(), &command, &at);
    work["tasks"] = port.with_subagent_task(with_command["tasks"].clone(), &subagent, &at)["tasks"].clone();
    // `withSubagentTask` answers the whole of `{tasks, count, kinds}`.
    Some(folded(json!({ "tasks": work["tasks"], "count": work["count"], "kinds": work["kinds"] })))
}

/// A new message closes a question nobody is waiting on any more.
pub fn supersede_open_questions(port: &impl IntakePort, key: &str, topic_id: Option<&Value>) {
    let Ok(open) = port.open_questions(key) else { return };
    if open.is_empty() {
        return;
    }
    let pending = port.has_pending_ask(key);
    let ended_at = now_ms();
    for question in open {
        let call = &question["call"];
        if port.asker_still_there(pending, call) {
            continue;
        }
        let error = "Superseded: a new message was sent instead of an answer";
        let call_id = js::display_opt(call.get("id"));
        port.update_tool_call_fields(key, &call_id, json!({ "status": "error", "askEnded": "superseded", "error": error, "endedAt": ended_at }), question["rowId"].as_str());
        port.broadcast_all(obj(vec![
            ("type", Some("stream:tool_result".into())),
            ("sessionKey", Some(key.into())),
            ("topicId", topic_id.cloned()),
            ("toolCallId", call.get("id").cloned()),
            ("status", Some("error".into())),
            ("error", Some(error.into())),
            ("endedAt", Some(ended_at.into())),
            ("askEnded", Some("superseded".into())),
        ]));
    }
}

/// The last `catch` of the streaming path: closes what the crashed turn left
/// open and answers 502.
pub fn close_crashed_turn(port: &impl IntakePort, scope: &super::TurnScope, crashed_row: Option<&str>, error: &str) -> super::Answer {
    let key = &scope.session_key;
    port.stop_turn_body(crashed_row);
    port.end_stream(key, None);
    if let Some(row) = crashed_row {
        let notice = port.crashed_turn_notice(row, error).filter(|n| !n.is_empty());
        port.close_crashed_row(row, notice.as_deref());
        if let Some(topic) = &scope.matched_topic {
            let text = notice.unwrap_or_else(|| format!("Errore interno di Topics: {}", port.short_error_detail(error)));
            let id = topic.get("id").cloned();
            port.broadcast_all(obj(vec![("type", Some("stream:error".into())), ("sessionKey", Some(key.as_str().into())), ("topicId", id.clone()), ("error", Some(text.as_str().into()))]));
            port.broadcast_all(obj(vec![
                ("type", Some("stream:end".into())), ("sessionKey", Some(key.as_str().into())), ("topicId", id), ("messageId", Some(row.into())),
                ("reason", Some("error".into())), ("error", Some(text.as_str().into())), ("dispatched", scope.dispatched.then_some(Value::Bool(true))),
            ]));
            end_turn_attention(port, Some(topic), &json!({ "messageId": row, "reason": "error", "error": text, "dispatched": scope.board_agent_turn }), None, None);
        }
    }
    super::Answer::json(502, json!({ "error": format!("Gateway WS error: {error}") }))
}
