//! `server/routes/topics-abort.ts`: `POST /api/chat/abort`.

use axum::http::HeaderMap;
use serde_json::{json, Value};

use super::{js_string, set, text_of, truthy, Answer};
use crate::ports::AbortPorts;

pub fn abort(ports: &dyn AbortPorts, method: &str, path: &str, headers: &HeaderMap, raw: &[u8]) -> Option<Answer> {
    if method != "POST" || path != "/api/chat/abort" {
        return None;
    }
    Some(stop(ports, headers, &super::read_json(raw)))
}

fn stop(ports: &dyn AbortPorts, headers: &HeaderMap, body: &Value) -> Answer {
    let Some(key) = body.get("sessionKey").filter(|k| truthy(k)).map(js_string) else {
        return Answer::error(400, "sessionKey required");
    };
    let key = key.as_str();
    let coordinator = ports.is_global_orchestrator_session(key);
    if coordinator && !ports.is_eligible_global_orchestrator_session(key) {
        return Answer::coded(409, "the global coordinator topic invariant is violated", "orchestrator_topic_invariant");
    }
    let at_stop = ports.active_stream(key).map(|s| s.token);
    let topic = ports.topic_by_session_key(key);
    let topic_id = topic.as_ref().and_then(|t| t["id"].as_str()).map(str::to_string);
    let connected = match ports.abort_provider_connected(key, coordinator) {
        Ok(connected) => connected,
        Err(error) => return Answer::error(503, &format!("provider unavailable: {error}")),
    };

    // A person's Stop reaches the sub-agents working for this chat too.
    let full_stop = ports.stops_subagents(headers, &body["cause"]);
    if full_stop {
        ports.write_queued_wakes_as_rows(key);
    }
    let stopped_children = if full_stop { ports.stop_native_children_of(key) } else { 0 };
    // Read again: the turn this Stop was for may have ended, a newer one is not its own.
    let stream = ports.active_stream(key).filter(|s| at_stop == Some(s.token));
    let Some(stream) = stream else {
        if let Some(background) = ports.stop_background_only(key, &ports.stop_cause(headers, &body["cause"])) {
            return Answer::ok(background);
        }
        if stopped_children > 0 {
            return Answer::ok(json!({ "ok": true, "stoppedSubagents": stopped_children, "cleared": false }));
        }
        // Nothing to stop: no effect, and the client must throw nothing away.
        return Answer::ok(json!({ "ok": false, "reason": "no_active_stream", "cleared": false }));
    };

    // Who stopped the turn is written down before anything else.
    let cause = ports.stop_cause(headers, &body["cause"]);
    let cause = cause.as_str();
    let person = cause == "user";
    let machine = ports.is_machine_stop(cause);
    let message_id = stream.message_id.as_deref().filter(|m| !m.is_empty());
    let turn_id = message_id.and_then(|m| ports.message_parent_id(m));
    ports.record_turn_cancelled(key, cause, turn_id.as_deref());
    if person {
        ports.note_ledger_stopped(key);
        // Before anything below ends the turn: its end is what would send them.
        ports.return_handed_over(key);
        ports.log_stop_pressed(key, topic_id.as_deref());
    } else if let Some(message_id) = message_id {
        ports.log_machine_stop(key, topic_id.as_deref(), cause, message_id);
    }
    // Read now: the provider's abort may discard the turn's row right away.
    let answered = message_id.filter(|_| machine).and_then(|m| ports.message_parent_id(m));
    // The provider first, then the SSE controller.
    if !person {
        eprintln!("[Abort] {key}: stopped by the machine ({cause})");
    }
    if connected {
        ports.provider_abort(key, cause);
    }
    ports.abort_stream_controller(key, stream.token);
    ports.release_human_hold(key, "turn aborted");

    // `clearMessages` is a proposal of the client; `cleared` is what lets it empty the page.
    let cleared = truthy(&body["clearMessages"]) && {
        let stored = ports.load_local_messages(key);
        let decision = ports.should_honor_clear(&stored, ports.count_messages(key));
        let wipe = truthy(&decision["shouldWipe"]);
        if wipe {
            eprintln!("[Abort] {key}: chat erased on clearMessages=true");
            ports.save_local_messages(key, &[]);
            ports.reset_provider_session_if_resettable(key);
        } else {
            eprintln!("[Abort] {key}: clearMessages=true ignored");
        }
        wipe
    };
    let mut discarded = None;
    if !cleared {
        // On this turn's row, by id, never on "the last row".
        if let Some(message_id) = message_id {
            let thinking = Some(stream.thinking.as_str()).filter(|t| !t.is_empty());
            let row = ports.finalize_stopped_row(key, message_id, &stream.content, thinking);
            discarded = ports.discard_if_empty_turn(key, row.as_ref());
        }
    }

    // The tools still open are closed and announced; a Stop ends the question on screen too.
    let because = machine.then(|| ports.machine_stop_tool_error(cause)).filter(|b| !b.is_empty());
    // Not the server's own close of an archived chat (`lib/close-asked-turn.ts`).
    let cancel_questions = !(ports.is_internal_request(headers) && body["keepQuestions"] == true);
    for call in ports.end_stream(key, because.as_deref(), cancel_questions) {
        let mut frame = super::object(vec![
            ("type", Some("stream:tool_result".into())),
            ("sessionKey", Some(key.into())),
            ("topicId", topic_id.clone().map(Value::from)),
            ("toolCallId", call.get("id").cloned()),
            ("status", Some("error".into())),
            ("result", call.get("result").cloned()),
            ("error", call.get("error").cloned()),
            ("endedAt", call.get("endedAt").cloned()),
            ("askEnded", call.get("askEnded").filter(|a| truthy(a)).cloned()),
        ]);
        if let Some(message_id) = message_id {
            set(&mut frame, "messageId", message_id.into());
        }
        ports.broadcast(frame);
    }
    // An empty turn the machine stopped leaves one service row.
    if let (true, Some(answered), Some(topic_id)) = (machine, answered.as_deref(), topic_id.as_deref()) {
        if !answered.is_empty() {
            ports.leave_machine_stop_notice(key, topic_id, cause, answered);
        }
    }
    let mut frame = super::object(vec![("type", Some("stream:end".into())), ("sessionKey", Some(key.into())), ("topicId", topic_id.clone().map(Value::from))]);
    if person {
        set(&mut frame, "reason", "user_abort".into());
    } else {
        set(&mut frame, "reason", "aborted".into());
        set(&mut frame, "stopReason", "cancelled".into());
    }
    if let Some(id) = discarded.filter(|d| !d.is_empty()) {
        set(&mut frame, "discardedMessageId", id.into());
    }
    ports.broadcast(frame);
    if let Some(topic_id) = topic.as_ref().map(|t| text_of(t, "id")).filter(|t| !t.is_empty()) {
        ports.turn_ended(topic_id);
    }
    Answer::ok(json!({ "ok": true, "cleared": cleared }))
}
