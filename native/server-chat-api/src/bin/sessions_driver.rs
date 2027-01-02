//! Talks to `sessions.parity.test.ts`: one case per line in, one answer per
//! line out. Every port is a fake that answers from `world.r` and notes what it
//! was asked to do, exactly as the fakes of the Bun side. Not a server.

use std::cell::RefCell;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

use axum::body::Body;
use axum::http::{HeaderMap, HeaderName, HeaderValue};
use serde_json::{json, Map, Value};
use topics_server_chat_api::policy::{self, BrokerTurnState};
use topics_server_chat_api::ports::*;
use topics_server_chat_api::sessions::{self, edit::EditAnswer, Answer};
use topics_server_chat_api::{markers, session_status};
use topics_server_core::js;

struct Fake {
    world: Value,
    effects: RefCell<Vec<Value>>,
}

impl Fake {
    /// The scripted answer of a port; `{"$by": {..}}` picks by the first argument.
    fn r(&self, name: &str, arg: &str) -> Value {
        let value = &self.world["r"][name];
        match value.get("$by") {
            Some(by) => by.get(arg).cloned().unwrap_or(Value::Null),
            None => value.clone(),
        }
    }
    fn some(&self, name: &str, arg: &str) -> Option<Value> {
        Some(self.r(name, arg)).filter(|v| !v.is_null())
    }
    fn flag(&self, name: &str, arg: &str) -> bool {
        self.r(name, arg) == true
    }
    fn text(&self, name: &str, arg: &str) -> Option<String> {
        self.r(name, arg).as_str().map(str::to_string)
    }
    fn list(&self, name: &str, arg: &str) -> Vec<Value> {
        self.r(name, arg).as_array().cloned().unwrap_or_default()
    }
    fn log(&self, name: &str, args: Value) {
        self.effects.borrow_mut().push(json!([name, args]));
    }
    fn db(&self) -> Option<rusqlite::Connection> {
        rusqlite::Connection::open(self.world["db"].as_str()?).ok()
    }
}

fn mark(mut row: Value, key: &str) -> Value {
    if let Some(o) = row.as_object_mut() {
        o.insert(key.into(), true.into());
    }
    row
}

impl SessionStore for Fake {
    fn topic_by_id(&self, id: &str) -> Option<Value> {
        // A topic just written is found again, as in the real store.
        let written = self.effects.borrow().iter().find(|e| e[0] == "write_fork" && e[1][0]["topic"]["id"] == id).map(|e| e[1][0]["topic"].clone());
        written.or_else(|| self.some("topic_by_id", id))
    }
    fn topic_by_session_key(&self, key: &str) -> Option<Value> {
        self.some("topic_by_session_key", key)
    }
    fn save_topic(&self, topic: &Value) {
        self.log("save_topic", json!([topic]));
    }
    fn broadcast(&self, frame: Value) {
        self.log("broadcast", json!([frame]));
    }
    fn is_global_orchestrator_session(&self, key: &str) -> bool {
        self.flag("is_global_orchestrator_session", key)
    }
    fn is_eligible_global_orchestrator_session(&self, key: &str) -> bool {
        self.flag("is_eligible_global_orchestrator_session", key)
    }
    fn is_global_orchestrator_topic(&self, id: &str) -> bool {
        self.flag("is_global_orchestrator_topic", id)
    }
}

impl HistoryPorts for Fake {
    fn load_thread_skeleton(&self, key: &str) -> Vec<Value> {
        self.list("load_thread_skeleton", key)
    }
    fn load_thread_rows(&self, rows: &[Value]) -> Vec<Value> {
        rows.iter().filter_map(|r| self.some("row", r["id"].as_str().unwrap_or(""))).collect()
    }
    fn load_local_messages(&self, key: &str, _: MessageColumns) -> Vec<Value> {
        self.list("load_local_messages", key)
    }
    fn hydrate_message_bodies(&self, rows: Vec<Value>, _: bool) -> Vec<Value> {
        rows.into_iter()
            .map(|r| {
                self.log("hydrate", json!([r["id"]]));
                mark(r, "hydrated")
            })
            .collect()
    }
    fn message_ids(&self, sql: &str, key: &str) -> Option<Vec<String>> {
        let read = |db: rusqlite::Connection| -> rusqlite::Result<Vec<String>> { db.prepare(sql)?.query_map([key], |r| r.get(0))?.collect() };
        self.db().and_then(|db| read(db).ok())
    }
    fn get_message_by_id(&self, id: &str) -> Option<Value> {
        self.some("get_message_by_id", id)
    }
    fn decode_column(&self, value: rusqlite::types::Value) -> Option<String> {
        match value {
            rusqlite::types::Value::Text(t) => Some(t),
            _ => None,
        }
    }
    fn flush_turn_body(&self, key: &str) {
        self.log("flush_turn_body", json!([key]));
    }
    fn is_streaming(&self, key: &str) -> Option<Value> {
        self.some("is_streaming", key)
    }
    fn stream_content(&self, key: &str) -> Option<Value> {
        self.some("stream_content", key)
    }
    fn broker_turn_state(&self, key: &str) -> BrokerTurnState {
        match self.text("broker_turn_state", key).as_deref() {
            Some("open") => BrokerTurnState::Open,
            Some("idle") => BrokerTurnState::Idle,
            _ => BrokerTurnState::Unknown,
        }
    }
    fn delete_message_reparenting(&self, id: &str) {
        self.log("delete_message", json!([id]));
    }
    fn boot_held(&self, _key: &str) -> bool {
        false
    }
    fn close_partial(&self, id: &str) {
        self.log("close_partial", json!([id]));
    }
    fn append_local_message(&self, key: &str, role: &str, content: &str) {
        self.log("append_local_message", json!([key, role, content]));
    }
    fn turn_state(&self, key: &str) -> Option<Value> {
        self.some("turn_state", key)
    }
    fn compaction_markers(&self, key: &str) -> Value {
        Value::Array(self.list("compaction_markers", key))
    }
    fn prompt_numbers(&self, thread: &[Value], machine: &[String]) -> Map<String, Value> {
        let mut machine = machine.to_vec();
        machine.sort();
        let ids: Vec<&Value> = thread.iter().map(|m| &m["id"]).collect();
        self.log("prompt_numbers", json!([ids, machine]));
        self.r("prompt_numbers", "").as_object().cloned().unwrap_or_default()
    }
    fn as_replayed(&self, row: Value, _: &str) -> Value {
        mark(row, "replayed")
    }
    fn with_live_tool_tails(&self, row: Value, _: &str) -> Value {
        mark(row, "tails")
    }
    fn quota_pct(&self, _: &Value, _: &str) -> Option<f64> {
        None
    }
    fn lean_row(&self, row: Value) -> Value {
        row
    }
    fn with_media_sizes(&self, row: Value) -> Value {
        row
    }
    fn provider_history(&self, key: &str, limit: f64) -> Result<Option<Value>, String> {
        self.log("provider_history", json!([key, limit]));
        match self.text("provider_history_error", key) {
            Some(error) => Err(error),
            None => Ok(self.some("provider_history", key)),
        }
    }
    fn sessions_dir(&self) -> PathBuf {
        self.world["sessions_dir"].as_str().unwrap_or("/nowhere").into()
    }
    fn read_transcript(&self, path: &Path) -> Result<Option<String>, String> {
        Ok(std::fs::read_to_string(path).ok())
    }
    fn append_chat_find(&self, result: &mut Value, messages: &[Value], query: &str, match_case: bool) {
        let ids: Vec<&Value> = messages.iter().map(|m| &m["id"]).collect();
        self.log("append_chat_find", json!([ids, query, match_case]));
        let total = result["total"].as_i64().unwrap_or(0) + messages.len() as i64;
        result["total"] = total.into();
    }
}

impl MovePorts for Fake {
    fn agent_auth_ok(&self, h: &HeaderMap) -> bool {
        h.contains_key("x-agent")
    }
    fn signer_is_human(&self, h: &HeaderMap) -> bool {
        h.contains_key("x-human")
    }
    fn is_verified_person(&self, h: &HeaderMap) -> bool {
        h.contains_key("x-verified")
    }
    fn person_only_body(&self, action: &str) -> Value {
        json!({ "error": format!("person only: {action}") })
    }
    fn client_project_path_refusal(&self, _: &HeaderMap, path: &str) -> Option<String> {
        self.flag("client_path_refused", path).then(|| "refused path".to_string())
    }
    fn canonical_project_path(&self, path: &str) -> String {
        path.to_string()
    }
    fn move_chat(&self, actor: &Value, topic_id: &str, to: &Value, _may_widen: bool) -> Value {
        self.log("move_chat", json!([actor, topic_id, to]));
        self.r("move_chat", topic_id)
    }
    fn has_move_grant(&self, key: &str) -> bool {
        self.flag("has_move_grant", key)
    }
    fn set_move_grant(&self, key: &str, granted: bool, by: &str) {
        self.log("set_move_grant", json!([key, granted, by]));
    }
}

impl OrchestratorPorts for Fake {
    fn count_topics(&self) -> i64 {
        self.r("count_topics", "").as_i64().unwrap_or(0)
    }
    fn is_guest(&self, h: &HeaderMap) -> bool {
        h.contains_key("x-guest")
    }
    fn ensure_global_orchestrator_session(&self, template: Value) -> Result<Value, String> {
        if let Some(error) = self.text("ensure_error", "") {
            return Err(error);
        }
        Ok(match self.some("existing_coordinator", "") {
            Some(topic) => json!({ "topic": topic, "created": false }),
            None => {
                self.log("save_topic", json!([template]));
                json!({ "topic": template, "created": true })
            }
        })
    }
    fn present_global_orchestrator_topic(&self, topic: &Value) -> Value {
        mark(topic.clone(), "presented")
    }
    fn reopen_attention(&self, id: &str) {
        self.log("reopen_attention", json!([id]));
    }
}

impl SessionControlPorts for Fake {
    fn terminal_session(&self, key: &str) -> Option<Value> {
        self.some("terminal_session", key)
    }
    fn switch_topic(&self, current: &Value, target: &str) -> Value {
        self.log("switch_topic", json!([current["id"], target]));
        self.r("switch_topic", target)
    }
    fn create_topic(&self, current: &Value, title: &str) -> Value {
        self.log("create_topic", json!([current["id"], title]));
        json!({ "id": "new-topic-id" })
    }
    fn scaffold_project(&self, name: &str) -> Result<(String, bool), String> {
        self.log("scaffold_project", json!([name]));
        if let Some(error) = self.text("scaffold_error", name) {
            return Err(error);
        }
        Ok((format!("/projects/{name}"), self.flag("project_exists", name)))
    }
    fn bind_topic_to_project(&self, topic: &str, dir: &str, focus: bool, gesture: bool) -> bool {
        self.log("bind_topic_to_project", json!([topic, dir, focus, gesture]));
        !self.flag("bind_fails", topic)
    }
    fn move_terminal_pane_to_project(&self, terminal: &Value, dir: &str) {
        self.log("move_terminal_pane", json!([terminal["id"], dir]));
    }
    fn resolve_project_ref(&self, reference: &str, trust: bool) -> Option<String> {
        self.log("resolve_project_ref", json!([reference, trust]));
        self.text("resolve_project_ref", reference)
    }
    fn seed_chat_project_unless_card(&self, key: &str, name: &str) {
        self.log("seed_chat_project", json!([key, name]));
    }
}

impl AbortPorts for Fake {
    fn return_handed_over(&self, _: &str) {}
    fn active_stream(&self, key: &str) -> Option<ActiveStreamView> {
        let s = self.some("active_stream", key)?;
        Some(ActiveStreamView {
            token: 1,
            message_id: s["messageId"].as_str().map(str::to_string),
            content: s["content"].as_str().unwrap_or("").into(),
            thinking: s["thinking"].as_str().unwrap_or("").into(),
        })
    }
    fn abort_provider_connected(&self, key: &str, _: bool) -> Result<bool, String> {
        match self.text("provider_error", key) {
            Some(error) => Err(error),
            None => Ok(!self.flag("provider_disconnected", key)),
        }
    }
    fn stops_subagents(&self, _: &HeaderMap, cause: &Value) -> bool {
        cause != "send-now"
    }
    fn stop_cause(&self, _: &HeaderMap, cause: &Value) -> String {
        cause.as_str().unwrap_or("user").into()
    }
    // Every request of the driver comes from outside.
    fn is_internal_request(&self, _: &HeaderMap) -> bool {
        false
    }
    fn is_machine_stop(&self, cause: &str) -> bool {
        cause != "user" && cause != "send-now"
    }
    fn machine_stop_tool_error(&self, cause: &str) -> String {
        format!("stopped: {cause}")
    }
    fn write_queued_wakes_as_rows(&self, key: &str) {
        self.log("write_queued_wakes", json!([key]));
    }
    fn stop_native_children_of(&self, key: &str) -> i64 {
        self.log("stop_native_children", json!([key]));
        self.r("stopped_children", key).as_i64().unwrap_or(0)
    }
    fn stop_background_only(&self, key: &str, cause: &str) -> Option<Value> {
        self.log("stop_background_only", json!([key, cause]));
        self.some("background", key)
    }
    fn message_parent_id(&self, id: &str) -> Option<String> {
        self.text("message_parent_id", id)
    }
    fn record_turn_cancelled(&self, key: &str, cause: &str, turn: Option<&str>) {
        self.log("record_turn_cancelled", json!([key, cause, turn]));
    }
    fn note_ledger_stopped(&self, key: &str) {
        self.log("note_ledger_stopped", json!([key]));
    }
    fn log_stop_pressed(&self, key: &str, topic: Option<&str>) {
        self.log("log_stop_pressed", json!([key, topic]));
    }
    fn log_machine_stop(&self, key: &str, topic: Option<&str>, cause: &str, message: &str) {
        self.log("log_machine_stop", json!([key, topic, cause, message]));
    }
    fn provider_abort(&self, key: &str, cause: &str) {
        self.log("provider_abort", json!([key, cause]));
    }
    fn abort_stream_controller(&self, key: &str, _: u64) {
        self.log("abort_controller", json!([key]));
    }
    fn release_human_hold(&self, key: &str, why: &str) {
        self.log("release_human_hold", json!([key, why]));
    }
    fn load_local_messages(&self, key: &str) -> Vec<Value> {
        self.list("load_local_messages", key)
    }
    fn count_messages(&self, key: &str) -> i64 {
        self.r("count_messages", key).as_i64().unwrap_or(0)
    }
    fn should_honor_clear(&self, _: &[Value], count: i64) -> Value {
        json!({ "shouldWipe": count <= 1 })
    }
    fn save_local_messages(&self, key: &str, messages: &[Value]) {
        self.log("save_local_messages", json!([key, messages]));
    }
    fn reset_provider_session_if_resettable(&self, key: &str) {
        self.log("reset_session", json!([key]));
    }
    fn finalize_stopped_row(&self, key: &str, row: &str, content: &str, thinking: Option<&str>) -> Option<Value> {
        self.log("finalize_stopped_row", json!([key, row, content, thinking]));
        Some(json!({ "id": row, "content": content }))
    }
    fn discard_if_empty_turn(&self, key: &str, row: Option<&Value>) -> Option<String> {
        self.log("discard_if_empty", json!([key, row.map(|r| &r["id"])]));
        self.text("discarded", key)
    }
    fn end_stream(&self, key: &str, because: Option<&str>, cancel: bool) -> Vec<Value> {
        self.log("end_stream", json!([key, because, cancel]));
        self.list("end_stream", key)
    }
    fn leave_machine_stop_notice(&self, key: &str, topic: &str, cause: &str, answered: &str) {
        self.log("machine_stop_notice", json!([key, topic, cause, answered]));
    }
    fn turn_ended(&self, topic: &str) {
        self.log("turn_ended", json!([topic, {}]));
    }
}

impl CommandPorts for Fake {
    fn default_model_of_provider(&self, provider: Option<&str>) -> Option<String> {
        self.text("default_model", provider.unwrap_or(""))
    }
    fn load_local_messages(&self, key: &str) -> Vec<Value> {
        self.list("load_local_messages", key)
    }
    fn save_local_messages(&self, key: &str, messages: &[Value]) {
        self.log("save_local_messages", json!([key, messages]));
    }
    fn base_dir(&self) -> PathBuf {
        self.world["base_dir"].as_str().unwrap_or("/nowhere").into()
    }
    fn consume_fork(&self, key: &str) {
        self.log("consume_fork", json!([key]));
    }
    fn clear_action(&self, key: &str) -> String {
        self.text("clear_action", key).unwrap_or_else(|| "none".into())
    }
    fn reset_provider_session(&self, key: &str) -> Result<(), String> {
        self.log("reset_session", json!([key]));
        Ok(())
    }
    fn send_to_session(&self, key: &str, text: &str) -> Result<(), String> {
        self.log("send_to_session", json!([key, text]));
        Ok(())
    }
    fn refresh_and_say(&self, _: &Value, what: &str) -> Map<String, Value> {
        self.log("refresh", json!([what]));
        self.r("refresh", what).as_object().cloned().unwrap_or_default()
    }
    fn compact_now(&self, key: &str) -> Option<Compaction> {
        let c = self.some("compact_now", key)?;
        Some(Compaction {
            compacted: c["compacted"] == true,
            busy: c["reason"] == "busy",
            before: c["before"].as_f64().unwrap_or(0.0),
            after: c["after"].as_f64().unwrap_or(0.0),
        })
    }
    fn insert_compaction_marker(&self, marker: Value) -> Value {
        self.log("insert_compaction_marker", json!([marker]));
        self.r("stored_marker", "")
    }
    fn reasoning_message(&self, provider: Option<&str>) -> String {
        format!("reasoning on {}", provider.unwrap_or("default"))
    }
    fn workspace_projects(&self) -> Vec<String> {
        self.list("workspace_projects", "").iter().filter_map(|v| v.as_str().map(str::to_string)).collect()
    }
    fn project_id_for_topic(&self, id: &str) -> Option<String> {
        self.text("project_id", id)
    }
    fn topic_command_processes(&self, id: &str) -> Vec<Value> {
        self.list("command_processes", id)
    }
    fn list_provider_sessions(&self, id: &str) -> Result<Option<Value>, String> {
        match self.text("list_sessions_error", id) {
            Some(error) => Err(error),
            None => Ok(self.some("list_sessions", id)),
        }
    }
    fn subagent_processes(&self, sessions: &Value) -> Vec<Value> {
        sessions.as_array().cloned().unwrap_or_default()
    }
    fn live_children(&self) -> Value {
        self.r("live_children", "")
    }
    fn live_work(&self, topic: &Value) -> Value {
        json!({ "of": topic["id"] })
    }
}

impl ForkPorts for Fake {
    fn is_side_question_topic_id(&self, id: &str) -> bool {
        id.starts_with("side-question-")
    }
    fn side_question_topic_id(&self, uuid: &str) -> String {
        format!("side-question-{uuid}")
    }
    fn delete_side_question(&self, topic: &Value) -> Result<(), String> {
        self.log("delete_side_question", json!([topic["id"]]));
        match self.text("delete_side_error", topic["id"].as_str().unwrap_or("")) {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }
    fn cleanup_stale_side_questions(&self) -> Result<i64, String> {
        Ok(0)
    }
    fn is_streaming(&self, key: &str) -> bool {
        self.flag("is_streaming", key)
    }
    fn has_limited_tools(&self, key: &str) -> bool {
        self.flag("limited_tools", key)
    }
    fn resolve_fork_provider(&self, topic: &Value) -> Result<String, String> {
        let id = topic["id"].as_str().unwrap_or("");
        match self.text("provider_error", id) {
            Some(error) => Err(error),
            None => Ok(self.text("provider", id).unwrap_or_else(|| "topics".into())),
        }
    }
    fn fork_mode_for(&self, provider: &str) -> Option<String> {
        self.text("fork_mode", provider)
    }
    fn load_active_thread(&self, key: &str) -> Vec<Value> {
        self.list("load_active_thread", key)
    }
    fn fork_point_index(&self, thread: &[Value]) -> Option<usize> {
        thread.iter().rposition(|m| m["role"] == "assistant")
    }
    fn requested_chat_tools(&self, tools: &Value) -> Result<Option<Vec<String>>, ()> {
        match tools {
            Value::Null => Ok(None),
            Value::Array(a) => a.iter().map(|v| v.as_str().map(str::to_string).ok_or(())).collect::<Result<Vec<_>, _>>().map(Some),
            _ => Err(()),
        }
    }
    fn fork_point(&self, key: &str, at: Option<&str>) -> Option<Value> {
        self.log("fork_point", json!([key, at]));
        self.some("fork_point", key)
    }
    fn cli_fork_blocker(&self, thread: &[Value], point: usize, last: Option<&Value>) -> Option<String> {
        self.log("cli_fork_blocker", json!([thread.len(), point, last]));
        self.text("fork_blocker", "")
    }
    fn copy_thread_for_fork(&self, thread: &[Value]) -> Vec<Value> {
        thread.iter().map(|m| mark(m.clone(), "copied")).collect()
    }
    fn history_room(&self, _: Option<&str>, _: bool) -> usize {
        self.r("history_room", "").as_u64().map_or(usize::MAX, |n| n as usize)
    }
    fn slugify(&self, name: &str) -> String {
        name.to_lowercase().replace(' ', "-")
    }
    fn count_topic_rows(&self) -> i64 {
        self.r("count_topics", "").as_i64().unwrap_or(0)
    }
    fn write_fork(&self, plan: &Value) {
        self.log("write_fork", json!([plan]));
    }
}

impl EditPorts for Fake {
    fn get_message_by_id(&self, id: &str) -> Option<Value> {
        self.some("get_message_by_id", id)
    }
    fn message_session_key(&self, id: &str) -> Option<String> {
        self.text("message_session_key", id)
    }
    fn subagent_by_session_key(&self, key: &str) -> Option<Value> {
        self.some("subagent", key)
    }
    fn is_adopted_subagent(&self, id: &str) -> bool {
        self.flag("adopted", id)
    }
    fn author_of_request(&self, _: &HeaderMap) -> Value {
        json!({ "authorPersonId": "person-1", "authorDeviceId": null })
    }
    fn create_root_sibling(&self, key: &str, role: &str, content: &Value, _: &Value) -> String {
        self.log("create_root_sibling", json!([key, role, content]));
        "11111111-1111-4111-8111-111111111111".into()
    }
    fn create_branch_message(&self, key: &str, parent: &str, content: &Value, author: &Value) -> String {
        self.log("create_branch_message", json!([key, parent, content, author]));
        "new-row".into()
    }
    fn is_streaming(&self, key: &str) -> bool {
        self.flag("is_streaming", key)
    }
    fn is_turn_open(&self, key: &str) -> bool {
        self.flag("turn_open", key)
    }
    fn resolve_edit_provider(&self, _: Option<&Value>) -> Result<String, String> {
        Ok("fake".into())
    }
    fn has_stream_http(&self, _: &str) -> bool {
        self.flag("has_stream_http", "")
    }
    fn load_active_thread(&self, key: &str) -> Vec<Value> {
        self.list("load_active_thread", key)
    }
    fn regeneration_prompt_block(&self, evidence: &Value) -> String {
        format!("BLOCK {}", evidence.as_array().map_or(0, Vec::len))
    }
    fn assemble_context(&self, key: &str, provider: &str, content: &Value, message: &str, thread: &[Value]) -> Value {
        let ids: Vec<&Value> = thread.iter().map(|m| &m["id"]).collect();
        self.log("assemble_context", json!([key, provider, content, message, ids]));
        json!({ "history": [{ "role": "system", "content": "ctx" }], "userContent": content })
    }
    fn complete(&self, _: &str, key: &str, messages: &[Value]) -> Result<String, EditFailure> {
        self.log("complete", json!([key, messages]));
        match self.text("complete_error", key) {
            Some(error) => Err(EditFailure::Other(error)),
            None => Ok(self.text("complete", key).unwrap_or_default()),
        }
    }
    fn open_http_stream(&self, _: &str, key: &str, messages: &[Value]) -> Result<SessionReply, EditFailure> {
        self.log("stream_http", json!([key, messages]));
        if let Some(error) = self.text("stream_error", key) {
            return Err(if error == "abort" { EditFailure::Aborted } else { EditFailure::Other(error) });
        }
        Ok(match self.some("stream_refused", key) {
            Some(r) => SessionReply::Refused { status: r["status"].as_u64().unwrap_or(500) as u16, text: r["text"].as_str().unwrap_or("").into() },
            None => SessionReply::Ok,
        })
    }
    fn create_branch_partial(&self, key: &str, parent: &str) -> String {
        self.log("create_branch_partial", json!([key, parent]));
        "partial-row".into()
    }
    fn finish_row(&self, key: &str, row: &str, content: &str) {
        self.log("finish_row", json!([key, row, content]));
    }
    fn start_stream(&self, key: &str, message: &str, _: &str) {
        self.log("start_stream", json!([key, message]));
    }
    fn turn_started(&self, topic: &str) {
        self.log("turn_started", json!([topic]));
    }
    fn turn_ended(&self, topic: &str, outcome: Value) {
        self.log("turn_ended", json!([topic, outcome]));
    }
    fn update_unread_count(&self, topic: &str) {
        self.log("update_unread", json!([topic]));
    }
    fn pipe_stream(&self, key: &str, _: Option<&str>, message: &str) -> Body {
        self.log("pipe_stream", json!([key, message]));
        Body::from("piped")
    }
}

fn pure(case: &Value) -> Value {
    let a = &case["args"];
    let s = |i: usize| a[i].as_str().unwrap_or("");
    match case["pure"].as_str().unwrap_or("") {
        "status" => session_status::session_status(s(0), &a[1], a[2].as_str()).into(),
        "delta" => {
            let (cumulative, delta) = markers::compute_clean_broadcast_delta(s(0), s(1));
            json!({ "cumulativeClean": cumulative, "delta": delta })
        }
        "strip" => markers::strip_slow_annotation(s(0)).into(),
        "live" => policy::is_turn_still_live(policy::HistoryCleanupInput {
            stream_in_memory: a[0] == true,
            has_partial_rows: a[1] == true,
            broker_state: match a[2].as_str() {
                Some("open") => Some(BrokerTurnState::Open),
                Some("idle") => Some(BrokerTurnState::Idle),
                Some(_) => Some(BrokerTurnState::Unknown),
                None => None,
            },
        })
        .into(),
        "consult" => policy::should_consult_broker(a[0] == true, a[1] == true).into(),
        "full_key" => policy::resolve_full_id_session_key(
            s(0),
            |k| a[1].get(k).and_then(Value::as_str).map(str::to_string),
            |i| a[2].get(i).and_then(Value::as_str).map(str::to_string),
        )
        .into(),
        "pretty" => sessions::commands::pretty(&a[0]).into(),
        _ => Value::Null,
    }
}

async fn run(case: Value) -> Value {
    if case["pure"].is_string() {
        return json!({ "result": pure(&case) });
    }
    let fake = Fake { world: case["world"].clone(), effects: RefCell::default() };
    let method = case["method"].as_str().unwrap_or("GET");
    let url = case["url"].as_str().unwrap_or("/");
    let (path, raw_query) = url.split_once('?').unwrap_or((url, ""));
    let query: Vec<(String, String)> = raw_query
        .split('&')
        .filter(|p| !p.is_empty())
        .map(|p| {
            let (k, v) = p.split_once('=').unwrap_or((p, ""));
            (k.to_string(), v.to_string())
        })
        .collect();
    let body = case["body"].as_str().unwrap_or("").as_bytes().to_vec();
    let mut headers = HeaderMap::new();
    for (k, v) in case["headers"].as_object().into_iter().flatten() {
        if let (Ok(k), Ok(v)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v.as_str().unwrap_or(""))) {
            headers.insert(k, v);
        }
    }
    let post_body = if method == "POST" { sessions::read_json(&body) } else { json!({}) };
    let db = fake.db();
    let answer = |a: Option<Answer>| a.map(|a| (a.status, js::stringify(&a.body)));
    let out: Option<(u16, String)> = match case["router"].as_str().unwrap_or("") {
        "history" => db.as_ref().and_then(|_| answer(sessions::history::history(&fake, method, path, &query, &post_body))),
        "tool_detail" => db.as_ref().and_then(|db| answer(sessions::history::tool_detail(&fake, db, method, path))),
        "find" => answer(sessions::history::history_find(&fake, method, path, &post_body)),
        "move" => answer(sessions::chat_move::chat_move(&fake, method, path, &headers, &body)),
        "orchestrator" => answer(sessions::orchestrator::ensure(&fake, method, path, &headers)),
        "control" => answer(sessions::session_control::session_control(&fake, method, path, &body)),
        "abort" => answer(sessions::abort::abort(&fake, method, path, &headers, &body)),
        "commands" if method == "POST" && path == "/api/open-project" => {
            let (a, frame) = sessions::open_project(&body);
            if let Some(frame) = frame {
                fake.log("broadcast", json!([frame]));
            }
            answer(Some(a))
        }
        "commands" => answer(sessions::commands::commands(&fake, method, path, &query, &body)),
        "fork" => answer(sessions::fork::fork(&fake, method, path, &body)),
        "edit" => match sessions::edit::edit(&fake, method, path, &headers, &body) {
            None => None,
            Some(EditAnswer::Json(a)) => answer(Some(a)),
            Some(other) => {
                let response = other.into_response();
                let status = response.status().as_u16();
                let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap_or_default();
                Some((status, String::from_utf8_lossy(&bytes).into_owned()))
            }
        },
        _ => None,
    };
    let effects = fake.effects.take();
    match out {
        Some((status, body)) => json!({ "status": status, "body": body, "effects": effects }),
        None => json!({ "status": null, "body": null, "effects": effects }),
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let stdout = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let case: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
        let answer = run(case).await;
        let mut out = stdout.lock();
        if writeln!(out, "{answer}").and_then(|()| out.flush()).is_err() {
            break;
        }
    }
}
