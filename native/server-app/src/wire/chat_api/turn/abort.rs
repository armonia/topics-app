//! `AbortPorts`: `POST /api/chat/abort`.

use topics_server_chat::api::TurnSteer;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

use axum::http::HeaderMap;
use serde_json::{json, Value};
use topics_server_chat::turn::shared_clear_messages_policy::should_honor_clear_messages;
use topics_server_chat_api::ports::{AbortPorts, ActiveStreamView, IntakePort, SessionStore, StreamPorts};
use topics_server_chat_around::goal_continuation::GoalContinuation;
use topics_server_chat_around::subagent_wake::SubagentWakeHub;
use topics_server_native_agent::subagent::NativeSubagents;
use topics_server_db::{activity_log, SystemEnv};
use topics_server_prompt::EndStreamOpts;
use topics_server_providers::openai::background_probes;
use topics_server_shared::server::abort_cause;
use topics_server_shared::server::background_notice::BackgroundNotices;

use super::around;
use super::ports::{lock, skipped, Ports};
use super::stream::abort_reason;

fn token(message_id: &str, started_at: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    (message_id, started_at).hash(&mut hasher);
    hasher.finish()
}

impl SessionStore for Ports {
    fn topic_by_id(&self, id: &str) -> Option<Value> {
        Ports::topic_by_id(self, id)
    }

    fn topic_by_session_key(&self, session_key: &str) -> Option<Value> {
        Ports::topic_by_session_key(self, session_key)
    }

    fn save_topic(&self, topic: &Value) {
        IntakePort::save_topic(self, topic);
    }

    fn broadcast(&self, frame: Value) {
        self.publish(frame);
    }

    fn is_global_orchestrator_session(&self, session_key: &str) -> bool {
        self.host().is_global_orchestrator_session(session_key)
    }

    fn is_eligible_global_orchestrator_session(&self, session_key: &str) -> bool {
        self.host().is_eligible_orchestrator_session(session_key)
    }

    fn is_global_orchestrator_topic(&self, topic_id: &str) -> bool {
        self.host().is_global_orchestrator_topic(topic_id)
    }
}

impl AbortPorts for Ports {
    fn active_stream(&self, session_key: &str) -> Option<ActiveStreamView> {
        self.prompt.streams().is_streaming(session_key).map(|s| ActiveStreamView {
            token: token(&s.message_id, &s.started_at),
            message_id: Some(s.message_id.clone()),
            content: s.content.clone(),
            thinking: s.thinking.clone(),
        })
    }

    fn abort_provider_connected(&self, session_key: &str, coordinator: bool) -> Result<bool, String> {
        let registry = self.registry()?;
        let pinned = || Ports::topic_by_session_key(self, session_key).and_then(|t| t["provider"].as_str().map(str::to_string));
        let name = if coordinator { Some("codex".to_string()) } else { pinned() };
        let provider = match registry.session_owner(session_key) {
            Some(owner) => owner,
            None => registry.get(name.as_deref())?,
        };
        let connected = provider.connected();
        lock(&self.live).provider = Some(provider);
        Ok(connected)
    }

    fn stops_subagents(&self, _headers: &HeaderMap, cause: &Value) -> bool {
        abort_cause::stop_reaches_subagents(self.internal, cause)
    }

    fn stop_cause(&self, _headers: &HeaderMap, cause: &Value) -> String {
        abort_cause::stop_cause_of(self.internal, cause)
    }

    fn is_internal_request(&self, _headers: &HeaderMap) -> bool {
        self.internal
    }

    fn is_machine_stop(&self, cause: &str) -> bool {
        abort_cause::machine_stop_tool_error(cause).is_some()
    }

    fn machine_stop_tool_error(&self, cause: &str) -> String {
        abort_cause::machine_stop_tool_error(cause).unwrap_or_default().to_string()
    }

    fn write_queued_wakes_as_rows(&self, session_key: &str) {
        match self.app.services.find::<SubagentWakeHub>() {
            Some(wakes) => wakes.write_queued_as_rows(session_key),
            None => skipped("server-chat-around::SubagentWakeHub"),
        }
    }

    fn stop_native_children_of(&self, session_key: &str) -> i64 {
        let Some(natives) = self.app.services.find::<NativeSubagents>() else {
            skipped("server-native-agent::NativeSubagents::stop_native_children_of");
            return 0;
        };
        // The abort runs on a blocking thread of the runtime.
        tokio::runtime::Handle::current().block_on(natives.stop_native_children_of(session_key)) as i64
    }

    /// Asked of every provider: the chat's own may have changed since.
    fn stop_background_only(&self, session_key: &str, cause: &str) -> Option<Value> {
        let probes = background_probes::stop_probes(self.registry().ok()?.registered());
        let stop = background_probes::stop_background_only(&probes, session_key, abort_reason(cause), || {
            match self.app.services.find::<GoalContinuation>() {
                Some(goals) => goals.stop_waiting(session_key),
                None => skipped("server-chat-around::GoalContinuation"),
            }
        });
        // The abort runs on a blocking thread of the runtime.
        let answer = tokio::runtime::Handle::current().block_on(stop)?;
        serde_json::to_value(answer).ok()
    }

    fn message_parent_id(&self, message_id: &str) -> Option<String> {
        self.db("parent row", |db| db.query_row("SELECT parent_id FROM messages WHERE id = ?", [message_id], |r| r.get::<_, Option<String>>(0))).flatten()
    }

    fn record_turn_cancelled(&self, session_key: &str, cause: &str, turn_id: Option<&str>) {
        let mut info = json!({ "end": "cancelled", "cause": cause, "detail": "POST /api/chat/abort" });
        if let Some(turn_id) = turn_id {
            info["turnId"] = turn_id.into();
        }
        StreamPorts::record_turn_end(self, session_key, info);
    }

    fn note_ledger_stopped(&self, _session_key: &str) {}

    fn return_handed_over(&self, session_key: &str) {
        let back = super::router_state(&self.app).intake.room.drop_handed_over(session_key);
        let Some(steer) = self.app.services.find::<TurnSteer>() else { return };
        for id in back {
            steer.held_in_line(session_key, &id);
        }
    }

    fn log_stop_pressed(&self, session_key: &str, topic_id: Option<&str>) {
        self.db("activity log", |db| {
            activity_log::log_stop_pressed(db, &SystemEnv, session_key, topic_id);
            Ok(())
        });
    }

    fn log_machine_stop(&self, session_key: &str, topic_id: Option<&str>, cause: &str, message_id: &str) {
        self.db("activity log", |db| {
            activity_log::log_machine_stop(db, &SystemEnv, session_key, topic_id, cause, message_id);
            Ok(())
        });
    }

    fn provider_abort(&self, session_key: &str, cause: &str) {
        // The turn closes first: the provider's own "aborted" must find it so.
        super::stop_live(&self.app, session_key);
        StreamPorts::provider_abort(self, session_key, cause);
        StreamPorts::provider_unregister_handler(self, session_key);
    }

    fn abort_stream_controller(&self, session_key: &str, wanted: u64) {
        let abort = self.prompt.streams().is_streaming(session_key).filter(|s| token(&s.message_id, &s.started_at) == wanted).and_then(|s| s.abort.clone());
        if let Some(abort) = abort {
            abort();
        }
    }

    fn release_human_hold(&self, session_key: &str, why: &str) {
        topics_server_prompt::ports::ThreadPorts::release_human_hold(self.prompt.thread_ports(), session_key, why);
    }

    fn load_local_messages(&self, session_key: &str) -> Vec<Value> {
        self.thread("load chat", |t| t.load_thread_skeleton(session_key, false)).unwrap_or_default().into_iter().map(Value::Object).collect()
    }

    fn count_messages(&self, session_key: &str) -> i64 {
        self.thread("count rows", |t| t.count_messages_by_session(session_key)).unwrap_or(0)
    }

    fn should_honor_clear(&self, stored: &[Value], count: i64) -> Value {
        json!({ "shouldWipe": should_honor_clear_messages(stored, usize::try_from(count).ok()).should_wipe })
    }

    fn save_local_messages(&self, session_key: &str, messages: &[Value]) {
        let messages: Vec<_> = messages.iter().filter_map(|m| m.as_object().cloned()).collect();
        self.thread("save chat", |t| t.save_local_messages(session_key, &messages));
    }

    fn reset_provider_session_if_resettable(&self, session_key: &str) {
        let Some(provider) = self.provider() else { return };
        let key = session_key.to_string();
        tokio::spawn(async move {
            if let Err(error) = provider.reset_session(&key).await {
                eprintln!("[Abort] {key}: the provider session did not reset: {error}");
            }
        });
    }

    fn finalize_stopped_row(&self, session_key: &str, row_id: &str, content: &str, thinking: Option<&str>) -> Option<Value> {
        let mut patch = json!({ "content": content, "partial": false, "streamedAt": null, "endReason": "stopped" });
        if let Some(thinking) = thinking {
            patch["thinking"] = thinking.into();
        }
        StreamPorts::update_message(self, session_key, patch, Some(row_id))
    }

    fn discard_if_empty_turn(&self, session_key: &str, row: Option<&Value>) -> Option<String> {
        IntakePort::discard_if_empty_turn(self, session_key, row)
    }

    fn end_stream(&self, session_key: &str, closed_because: Option<&str>, cancel_questions: bool) -> Vec<Value> {
        let opts = EndStreamOpts { closed_because: closed_because.map(str::to_string), cancel_questions, ..EndStreamOpts::default() };
        self.thread("end stream", |t| Ok(self.prompt.end_stream(t, session_key, &opts))).unwrap_or_default()
    }

    /// `leaveMachineStopNotice`: under a machine's own envelope, a chat that
    /// would end on the unanswered message says why it was stopped.
    fn leave_machine_stop_notice(&self, session_key: &str, topic_id: &str, cause: &str, answered_message_id: &str) {
        let answered = self.thread("answered row", |t| t.get_message_by_id(answered_message_id)).flatten();
        let envelope = answered.is_some_and(|row| {
            row.get("role").is_some_and(|r| r == "user")
                && row.get("blocks").and_then(Value::as_array).is_some_and(|b| b.iter().any(|b| b["kind"] == "dispatched-envelope" || b["kind"] == "scheduled-job"))
        });
        if !envelope {
            return;
        }
        let thread = AbortPorts::load_local_messages(self, session_key);
        if !thread.last().is_some_and(|last| last["id"] == answered_message_id && last["role"] == "user") {
            return;
        }
        let Some(sentence) = abort_cause::machine_stop_tool_error(cause) else { return };
        let mut blocks = vec![json!({ "kind": "machine-stop", "cause": cause, "text": sentence })];
        if let Some(notices) = self.app.services.find::<BackgroundNotices>() {
            blocks.extend(notices.take_closed_notices(session_key));
        }
        let blocks = Value::Array(blocks);
        // `content` stays empty on purpose: whoever reads it alone must not see the row.
        let notice = match IntakePort::append_local_message(self, session_key, "assistant", &"".into(), None, Some(&blocks), None) {
            Ok(notice) => notice,
            Err(error) => return eprintln!("[chat] the stop notice of {session_key} was not written: {error}"),
        };
        let said: Vec<&str> = blocks.as_array().into_iter().flatten().map(|b| b["text"].as_str().unwrap_or_default()).collect();
        self.publish(json!({
            "type": "message:new", "topicId": topic_id, "sessionKey": session_key, "role": "assistant",
            "messageId": notice["id"], "content": said.join(" "), "preview": "", "blocks": blocks,
        }));
    }

    fn turn_ended(&self, topic_id: &str) {
        around::turn_ended(&self.app, topic_id, &json!({}));
    }
}
