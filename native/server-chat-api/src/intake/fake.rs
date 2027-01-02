//! A port answering from a JSON "world" and recording every effect: what the
//! tests and the parity driver wire instead of the other cards.

use std::sync::{Mutex, MutexGuard};

use serde_json::{json, Value};

use super::{obj, Answer, ChatRequest, Route};
use crate::ports::*;

#[derive(Debug, Default)]
pub struct FakePort {
    pub world: Value,
    pub effects: Mutex<Vec<Value>>,
    rows: Mutex<u32>,
}

impl FakePort {
    pub fn new(world: Value) -> Self {
        Self { world, ..Self::default() }
    }

    pub fn recorded(&self) -> Vec<Value> {
        self.lock().clone()
    }

    fn lock(&self) -> MutexGuard<'_, Vec<Value>> {
        self.effects.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn record(&self, name: &str, args: Value) {
        self.lock().push(json!([name, args]));
    }

    /// `diskFull`: nothing that has to be written is.
    fn disk(&self) -> Result<(), String> {
        if self.flag("diskFull") { Err("no space left".to_string()) } else { Ok(()) }
    }

    fn flag(&self, name: &str) -> bool {
        self.world[name] == Value::Bool(true)
    }

    fn text(&self, name: &str) -> Option<String> {
        self.world[name].as_str().map(str::to_string)
    }

    fn some(&self, name: &str) -> Option<Value> {
        Some(self.world[name].clone()).filter(|v| !v.is_null())
    }

    fn provider(&self, value: &Value) -> ProviderInfo {
        ProviderInfo {
            name: value["name"].as_str().unwrap_or("").into(),
            connected: value["connected"] != false,
            streaming: value["streaming"] == true,
            can_reattach: value["canReattach"] == true,
            can_adopt_woken: value["canAdoptWoken"] == true,
            default_model: value["defaultModel"].as_str().map(str::to_string),
            has_stream_http: value["hasStreamHttp"] == true,
        }
    }
}

#[allow(unused_variables)]
impl IntakePort for FakePort {
    fn is_internal(&self) -> bool { self.flag("internal") }
    fn reopen_if_auto_archived(&self, topic: &Value) -> Option<Value> {
        self.flag("autoArchived").then(|| {
            self.record("reopen", topic["id"].clone());
            let mut open = topic.clone();
            open["archived"] = false.into();
            open
        })
    }
    fn agent_auth_ok(&self) -> bool { self.flag("agentAuth") }
    fn request_identity(&self) -> Value { self.world["identity"].clone() }
    fn parse_sender(&self, raw: &Value) -> Option<Value> { if raw.is_null() { None } else { self.some("sender") } }
    fn sender_allowed(&self, identity: &Value) -> bool { self.flag("senderAllowed") }
    fn author_for_sender(&self, sender: &Value) -> Result<Value, String> { Ok(json!({ "authorPersonId": "sender" })) }
    fn author_from_identity(&self, identity: &Value) -> Option<Value> { self.some("author") }
    fn topic_by_session_key(&self, key: &str) -> Option<Value> {
        let topic = &self.world["topic"];
        (topic["sessionKey"] == key).then(|| topic.clone())
    }
    fn topic_by_id(&self, id: &str) -> Option<Value> {
        let topic = &self.world["topic"];
        (topic["id"] == id).then(|| topic.clone())
    }
    fn save_topic(&self, topic: &Value) { self.record("saveTopic", json!({ "provider": topic["provider"] })) }
    fn touch_topic_activity(&self, id: &str, updated_at: &str) -> Option<Value> { Some(json!({ "id": id })) }
    fn update_unread_count(&self, id: &str) { self.record("unread", json!(id)) }
    fn chat_deleted(&self, session_key: &str) -> bool { self.flag("chatDeleted") }
    fn worktree_archived(&self, worktree_id: &str) -> bool { self.flag("worktreeArchived") }
    fn running_task_owns_topic(&self, topic_id: &str) -> bool { self.flag("taskOwns") }
    fn is_global_orchestrator_topic(&self, topic_id: &str) -> bool { self.flag("globalOrchestrator") }
    fn is_eligible_orchestrator_session(&self, key: &str) -> bool { self.flag("eligible") }
    fn project_id_of_topic(&self, topic_id: Option<&str>) -> Option<String> { self.text("projectId") }
    fn resolve_topic_cwd(&self, topic: &Value) -> Option<String> { topic["projectPath"].as_str().map(str::to_string) }
    fn auto_bind_project(&self, topic: &Value) { self.record("autoBind", topic["id"].clone()) }
    fn detect_localhost_auto_nav(&self, content: &str, topic: Option<&Value>) {}
    fn forget_browser_navigation(&self, topic_id: &str) {}
    fn scaffold_project(&self, name: &str) -> Result<(String, bool), String> {
        self.record("scaffold", json!(name));
        Ok((format!("{}/{name}", self.text("workspace").unwrap_or_default()), self.flag("projectExists")))
    }
    fn bind_topic_to_project(&self, topic_id: &str, dir: &str) { self.record("bind", json!({ "topicId": topic_id, "dir": dir })) }
    fn resolve_project_ref(&self, arg: &str) -> Option<String> { self.world["refs"][arg].as_str().map(str::to_string) }
    fn workspace_projects(&self) -> Vec<String> {
        self.world["workspaceProjects"].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default()
    }
    fn broadcast_all(&self, frame: Value) { self.record("broadcast", frame) }
    fn broadcast_to_topic(&self, topic_id: &str, frame: Value) { self.record("broadcast", frame) }
    fn classify_turn_end(&self, frame: &Value) -> Value { json!({ "outcome": "done", "resumes": false }) }
    fn attention_turn_started(&self, topic_id: &str, dispatched: bool, archived: bool) {
        self.record("turnStarted", json!({ "dispatched": dispatched, "archived": archived }))
    }
    fn attention_turn_ended(&self, topic_id: &str, end: Value) { self.record("turnEnded", end) }
    fn background_of(&self, provider: &str, key: &str) -> Option<Value> { self.some("background") }
    fn command_wake_state(&self, key: &str, own_wake: Option<&str>) -> String { self.text("commandWake").unwrap_or_else(|| "none".into()) }
    fn subagent_wake_state(&self, key: &str) -> String { self.text("subagentWake").unwrap_or_else(|| "none".into()) }
    fn external_waits(&self, key: &str) -> Value { self.some("externalWaits").unwrap_or_else(|| json!({})) }
    fn with_command_task(&self, tasks: Value, state: &str, at: &str) -> Value { json!({ "tasks": tasks, "count": 0, "kinds": [] }) }
    fn with_subagent_task(&self, tasks: Value, state: &str, at: &str) -> Value { json!({ "tasks": tasks, "count": 0, "kinds": [] }) }
    fn with_external_waits(&self, tasks: Value, waits: &Value) -> Value { tasks }

    fn append_local_message(&self, key: &str, role: &str, content: &Value, author: Option<&Value>, blocks: Option<&Value>, client_message_id: Option<&str>) -> Result<Value, String> {
        if let Some(error) = self.text("appendError") {
            return Err(error);
        }
        let mut rows = self.rows.lock().unwrap_or_else(|p| p.into_inner());
        *rows += 1;
        let id = format!("row-{}", *rows);
        self.record("append", obj(vec![("role", Some(role.into())), ("content", Some(content.clone())), ("clientMessageId", client_message_id.map(Value::from))]));
        Ok(json!({ "id": id }))
    }
    fn update_last_message(&self, key: &str, updates: Value, row_id: &str) -> Option<Value> {
        self.record("update", updates);
        Some(json!({ "id": row_id }))
    }
    fn create_partial_message(&self, key: &str) -> Value { json!({ "id": "partial-1" }) }
    fn discard_if_empty_turn(&self, key: &str, row: Option<&Value>) -> Option<String> {
        self.record("discard", json!(row.map(|r| r["id"].clone())));
        None
    }
    fn add_tool_call(&self, key: &str, call: Value, row_id: &str) { self.record("addTool", call) }
    fn update_tool_call_result(&self, key: &str, tool_call_id: &str, result: &str, row_id: &str) { self.record("toolResult", json!(result)) }
    fn update_tool_call_fields(&self, key: &str, tool_call_id: &str, patch: Value, row_id: Option<&str>) { self.record("toolFields", patch) }
    fn close_crashed_row(&self, row_id: &str, content: Option<&str>) { self.record("crashed", json!(content)) }
    fn crashed_turn_notice(&self, row_id: &str, error: &str) -> Option<String> { self.text("crashNotice") }
    fn short_error_detail(&self, error: &str) -> String { error.to_string() }
    fn held_user_row_exists(&self, row_id: &str, key: &str) -> bool { self.flag("heldRowExists") }
    fn row_stored_under_key(&self, key: &str, message_key: &str) -> Option<String> { self.world["storedKeys"][message_key].as_str().map(str::to_string) }
    fn key_taken_by(&self, error: &str, key: &str, message_key: Option<&str>) -> Option<String> { self.text("takenBy") }
    fn user_row_marks(&self, input: Value) -> Option<Value> {
        // Asked for only: the parity driver compares the effects with Bun's.
        if self.flag("recordMarks") {
            self.record("marks", input);
        }
        None
    }
    fn repeated_row_marks(&self, key: &str, content: &Value) -> Value { Value::Null }
    fn note_resend_copy(&self, key: &str, resend_of: &str, row_id: &str) { self.record("resendCopy", json!(resend_of)) }
    fn open_questions(&self, key: &str) -> Result<Vec<Value>, String> { Ok(self.world["openQuestions"].as_array().cloned().unwrap_or_default()) }
    fn has_pending_ask(&self, key: &str) -> bool { self.flag("pendingAsk") }
    fn asker_still_there(&self, pending_ask: bool, call: &Value) -> bool { self.flag("askerThere") }

    fn is_streaming(&self, key: &str) -> Option<Value> { self.some("streaming") }
    fn turn_ledger(&self, key: &str, ignore_boot: bool) -> Option<TurnLedger> {
        self.some("ledger").map(|l| TurnLedger {
            open: l["open"] == true,
            state: l["state"].clone(),
            sources: l["sources"].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default(),
        })
    }
    fn start_stream(&self, key: &str, message_id: &str, survives_restart: bool, broker_keeps: bool) { self.record("startStream", json!(message_id)) }
    fn end_stream(&self, key: &str, row_id: Option<&str>) { self.record("endStream", json!(row_id)) }
    fn stop_turn_body(&self, row_id: Option<&str>) {}

    fn idempotency_lookup(&self, slot: &str) -> Option<String> { self.world["takenSlots"][slot].as_str().map(str::to_string) }
    fn idempotency_remember(&self, slot: &str, row_id: &str) { self.record("remember", json!(slot)) }
    fn new_uuid(&self) -> String { "uuid".into() }
    fn chat_turn_origin(&self, input: Value) -> Value { self.some("origin").unwrap_or_else(|| json!({ "kind": "person" })) }
    fn turn_gate_allowed(&self, origin: &Value, project_id: &str) -> bool { !self.flag("projectPaused") }
    fn hold_until_resumed(&self, project_id: &str, hold_key: &str, session_key: &str, payload: String, sender: &Value) -> Result<(), String> {
        self.record("hold", json!({ "projectId": project_id, "key": hold_key, "payload": payload }));
        self.disk()
    }
    fn quiet_skip(&self) -> bool { self.flag("quiet") }
    fn machine_has_room(&self, key: &str) -> bool { !self.flag("machineFull") }
    fn hold_at_ceiling(&self, session_key: &str, key: &str, payload: String, sender: &Value) -> Result<bool, String> {
        let full = self.flag("machineFull");
        if full {
            self.record("park", json!({ "sessionKey": session_key, "key": key, "payload": payload }));
            self.disk()?;
        }
        Ok(full)
    }
    fn saving_intercept(&self, key: &str, text: &str, body: &Value, author: Option<&Value>) -> Option<Value> { self.some("saving") }
    fn has_answer_relay(&self) -> bool { self.flag("relay") }
    fn relay_claim(&self, key: &str, tool_call_id: &str) -> Option<Value> { self.some("claim") }
    fn relay_take_owed(&self, key: &str) -> Option<Value> { self.some("owed") }
    fn relay_not_carried(&self, carry: &Value) { self.record("notCarried", carry.clone()) }
    fn relay_heard(&self, carry: &Value) { self.record("heard", carry.clone()) }
    fn take_held_results(&self, key: &str) -> Option<Value> { self.some("heldResults") }
    fn held_results_heard(&self, carried: &Value) { self.record("resultsHeard", carried.clone()) }
    fn held_results_lost(&self, carried: &Value) { self.record("resultsLost", carried.clone()) }
    fn register_recall(&self, key: &str, place: Value) { self.record("recall", place) }

    fn takes_steer(&self, key: &str) -> bool { self.world["steerTargets"][key] == Value::Bool(true) }
    fn steer_state(&self, key: &str, id: &str) -> Option<Value> { self.world["steerStates"].get(format!("{key} {id}")).cloned() }
    fn offer_steer(&self, key: &str, text: &str, meta: Value) -> Option<String> { self.record("steerMeta", meta); self.text("steerId") }
    fn waiting_taken(&self, key: &str, id: &str, row_id: &str) { self.record("waitingTaken", json!([id, row_id])) }
    fn note_steer_message(&self, key: &str, id: &str, row_id: &str) { self.record("steerRow", json!(row_id)) }
    fn note_steer_failed(&self, key: &str, id: &str) { self.record("steerFailed", json!(id)) }
    fn steered_mark(&self, meta: &Value) -> Value { json!({ "kind": "steered" }) }
    fn attended_by_steer(&self, key: &str, meta: &Value) {}
    async fn turn_ended(&self, key: &str) { std::future::pending().await }

    fn resume_attempt_of(&self, body: &Value) -> i64 { self.world["resumeAttempt"].as_i64().unwrap_or(0) }
    fn is_blank_for_api(&self, text: &str) -> bool { self.flag("blank") }
    fn is_machine_body(&self, body: &Value) -> bool { self.flag("machineBody") }
    fn is_person_sender(&self, body: &Value) -> bool { self.flag("personSender") }
    fn plan_mode_for(&self, turn_flag: bool, autonomy: Option<&str>) -> bool { turn_flag || autonomy == Some("ask") }
    fn is_side_question_topic(&self, topic_id: &str) -> bool { self.flag("sideQuestion") }
    fn readable_answers(&self, text: &str) -> String { text.to_string() }
    fn last_user_text(&self, messages: &Value) -> String { self.text("lastUserText").unwrap_or_default() }
    fn subagent_of(&self, key: &str) -> Option<SubagentOfChat> {
        self.some("subagent").map(|s| SubagentOfChat {
            id: s["id"].as_str().unwrap_or("").into(),
            runtime: s["runtime"].as_str().unwrap_or("").into(),
            adopted: s["adopted"] == true,
        })
    }
    fn checkpoints_enabled(&self) -> bool { self.flag("checkpoints") }
    async fn capture_checkpoint(&self, project_path: &str, key: &str, label: &str) -> Result<(), String> {
        self.record("checkpoint", json!(label));
        Ok(())
    }

    fn resolve_provider(&self, topic: Option<&Value>) -> Result<ProviderInfo, ResolveError> {
        if let Some(error) = self.some("routingError") {
            return Err(ResolveError::RoutingIncompatible {
                message: error["message"].as_str().unwrap_or("").into(),
                code: error["code"].as_str().unwrap_or("").into(),
                provider: error["provider"].as_str().map(str::to_string),
            });
        }
        Ok(self.provider(&self.world["provider"]))
    }
    fn provider_by_name(&self, name: &str) -> Result<ProviderInfo, String> {
        self.world["providers"].get(name).map(|p| self.provider(p)).ok_or_else(|| "unavailable".into())
    }
    fn context_epoch(&self, provider: &str, key: &str) -> Option<i64> { None }
    fn register_stream_handler(&self, provider: &str, key: &str, run_id: Option<&str>) { self.record("register", json!(run_id)) }
    fn unregister_stream_handler(&self, provider: &str, key: &str) { self.record("unregister", Value::Null) }
    async fn complete(&self, provider: &str, messages: &Value, key: &str) -> Result<String, String> {
        match self.text("completeError") {
            Some(error) => Err(error),
            None => Ok(self.text("completion").unwrap_or_default()),
        }
    }
    async fn stream_http(&self, provider: &str, messages: &Value, key: &str) -> Result<HttpReply, (bool, String)> {
        if let Some(error) = self.some("httpError") {
            return Err((error["abort"] == true, error["message"].as_str().unwrap_or("").into()));
        }
        let reply = &self.world["http"];
        Ok(HttpReply {
            status: reply["status"].as_u64().and_then(|s| u16::try_from(s).ok()).unwrap_or(200),
            content_type: reply["contentType"].as_str().unwrap_or("").into(),
            text: reply["text"].as_str().unwrap_or("").into(),
        })
    }
    fn consume_gateway(&self, key: &str, partial_id: &str) { self.record("consume", json!(partial_id)) }
    fn provider_survives_restart(&self, provider: &str) -> bool { false }
    fn turn_survives_restart(&self, provider_reattaches: bool, board_card: bool) -> bool { provider_reattaches }
    fn record_usage(&self, session_key: &str, topic_id: Option<&str>, model: &str, input: f64, output: f64) {
        self.record("usage", json!({ "model": model, "input": input, "output": output }))
    }

    fn provider_strategy(&self, provider: &str) -> Value { json!("history-aware") }
    async fn enforce_context_ceiling(&self, key: &str, topic_id: Option<&str>, provider: &str) -> Value {
        self.some("ceiling").unwrap_or_else(|| json!({ "action": "none" }))
    }
    fn delegation_nudge(&self, used: &Value) -> String { "NUDGE".into() }
    async fn recall_memory(&self, content: &str, working_dir: Option<&str>) -> Option<String> { self.text("recall") }
    fn push_snapshot(&self, envelope: &Value) { self.record("snapshot", envelope.clone()) }
    fn inline_dedup_off(&self) -> bool { self.flag("dedupOff") }
    fn claude_session_id(&self, key: &str) -> Option<String> { self.text("claudeSessionId") }
    fn compaction_count(&self, key: &str) -> i64 { self.world["compactions"].as_i64().unwrap_or(0) }
    fn inline_scope(&self, claude_session_id: Option<&str>, compactions: i64, epoch: Option<i64>) -> String {
        format!("{}#{compactions}", claude_session_id.unwrap_or("(none)"))
    }
    fn adapt_envelope(&self, envelope: &Value, dedup: Option<&str>, slash_cwd: Option<&str>, cli_session_key: Option<&str>) -> Value {
        let mut payload = json!({ "userContent": envelope["userMessage"]["content"] });
        if dedup.is_some() {
            payload["inlineSlots"] = json!({ "a": 1 });
        }
        payload
    }
    fn mark_inline_sent(&self, key: &str, scope: &str, payload: &Value) -> bool { true }
    fn rekey_inline_sent(&self, key: &str, from: &str, to: &str) { self.record("rekey", json!([from, to])) }
    fn is_passthrough_provider(&self, provider: &str) -> bool { matches!(provider, "claude" | "openai") }
    fn passthrough_tools(&self, with_browser: bool) -> Vec<Value> { vec![json!({ "name": if with_browser { "browser" } else { "control" } })] }
    fn has_browser_service(&self) -> bool { self.flag("browser") }
    fn record_turn_tools(&self, topic_id: &Value, tools: &[Value]) {}
}

/// A route that answers from a list, for the replays.
#[derive(Default)]
pub struct FakeRoute {
    pub answers: Mutex<Vec<Result<Answer, String>>>,
    pub asked: Mutex<Vec<Value>>,
}

impl Route for FakeRoute {
    async fn post(&self, request: ChatRequest) -> Result<Answer, String> {
        self.asked.lock().unwrap_or_else(|p| p.into_inner()).push(request.body.unwrap_or(Value::Null));
        let mut answers = self.answers.lock().unwrap_or_else(|p| p.into_inner());
        if answers.is_empty() {
            Err("no answer".into())
        } else {
            answers.remove(0)
        }
    }
}

/// A stream half that records what the intake asks of it.
#[derive(Debug, Default)]
pub struct FakeSeam {
    pub calls: Vec<String>,
    pub finalized: bool,
}

impl StreamSeam for FakeSeam {
    fn close_turn_with_failure(&mut self, error: &str, row_id: &str) -> String {
        self.calls.push(format!("fail {row_id}"));
        format!("failed: {error}")
    }
    fn undo_inline_mark(&mut self) { self.calls.push("undo".into()) }
    fn is_finalized(&self) -> bool { self.finalized }
    fn set_finalized(&mut self) { self.finalized = true }
    async fn write_sse(&mut self, data: &str) { self.calls.push(data.to_string()) }
    async fn write_turn_end_error(&mut self) { self.calls.push("turn-end error".into()) }
    async fn close_client(&mut self) { self.calls.push("close".into()) }
}
