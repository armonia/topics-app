//! A fake of every port, for the unit tests and the parity driver: each call is
//! recorded under the name of the TypeScript function, and answers what the
//! script says for that name (the last value repeats).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::{json, Value};

use super::ports::*;

#[derive(Default)]
struct State {
    script: HashMap<String, Vec<Value>>,
    calls: Vec<Value>,
    bindings: Vec<AnswerBinding>,
}

#[derive(Clone, Default)]
pub struct Scripted(Arc<Mutex<State>>);

fn opt_str(v: Value) -> Option<String> {
    v.as_str().map(str::to_string)
}

fn yes(v: Value) -> bool {
    v.as_bool().unwrap_or(false)
}

fn list(v: Value) -> Vec<Value> {
    match v {
        Value::Array(items) => items,
        _ => Vec::new(),
    }
}

fn strings(v: Value) -> Vec<String> {
    list(v).into_iter().filter_map(opt_str).collect()
}

fn thrown(v: Value) -> Result<Value, String> {
    match v.get("$throw").and_then(Value::as_str) {
        Some(message) => Err(message.to_string()),
        None => Ok(v),
    }
}

fn waited(v: Value) -> Result<Value, WaitError> {
    match v.get("$throw").and_then(Value::as_str) {
        Some(message) => Err(WaitError { timeout: v["code"] == "timeout", message: message.to_string() }),
        None => Ok(v),
    }
}

fn some(v: Value) -> Option<Value> {
    (!v.is_null()).then_some(v)
}

impl Scripted {
    pub fn new(script: &Value) -> Self {
        let fake = Self::default();
        for (name, values) in script.as_object().into_iter().flatten() {
            fake.lock().script.insert(name.clone(), list(values.clone()));
        }
        fake
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn calls(&self) -> Vec<Value> {
        self.lock().calls.clone()
    }

    #[allow(dead_code)]
    pub fn names(&self) -> Vec<String> {
        self.calls().iter().filter_map(|c| c[0].as_str().map(str::to_string)).collect()
    }

    /// Runs the `on_unclaimed` of every delivered answer, as the buffer does when no leg collects it.
    pub fn unclaimed(&self) {
        let bindings = std::mem::take(&mut self.lock().bindings);
        for binding in bindings {
            (binding.on_unclaimed)(json!({ "late": "answer" }));
        }
    }

    fn scripted(&self, name: &str) -> Option<Value> {
        self.lock().script.get(name).and_then(|queue| queue.first().cloned())
    }

    fn record(&self, name: &str, args: Value) {
        let mut call = vec![Value::from(name)];
        call.extend(list(args));
        self.lock().calls.push(Value::Array(call));
    }

    fn call(&self, name: &str, args: Value) -> Value {
        self.record(name, args);
        let mut state = self.lock();
        match state.script.get_mut(name) {
            Some(queue) if queue.len() > 1 => queue.remove(0),
            Some(queue) => queue.first().cloned().unwrap_or(Value::Null),
            None => Value::Null,
        }
    }
}

impl ChatRows for Scripted {
    fn is_global_orchestrator_session(&self, sk: &str) -> bool {
        yes(self.call("isGlobalOrchestratorSession", json!([sk])))
    }
    fn topic_by_session_key(&self, sk: &str) -> Option<Value> {
        some(self.call("getTopicBySessionKey", json!([sk])))
    }
    fn recent_active_rows(&self, sk: &str, limit: Option<u32>) -> Result<Vec<Value>, String> {
        thrown(self.call("recentActiveRows", json!([sk, limit]))).map(list)
    }
    fn row_carrying_tool(&self, rows: &[Value], tool: &str) -> Option<String> {
        opt_str(self.call("rowCarryingTool", json!([rows, tool])))
    }
    fn update_tool_call_fields(&self, sk: &str, tool: &str, patch: Value, row: &str) {
        self.record("updateToolCallFields", json!([sk, tool, patch, { "rowId": row }]));
    }
    fn broadcast(&self, frame: Value) {
        self.record("broadcastToAll", json!([frame]));
    }
}

impl PermissionPorts for Scripted {
    fn spawned_child_of(&self, sk: &str) -> bool {
        yes(self.call("spawnedChildOf", json!([sk])))
    }
    fn stream_unattended(&self, sk: &str) -> bool {
        yes(self.call("isStreaming", json!([sk]))["unattended"].clone())
    }
    fn streaming_message_id(&self, sk: &str) -> Option<String> {
        opt_str(self.call("isStreaming", json!([sk]))["messageId"].clone())
    }
    fn session_is_free(&self, level: Option<&str>) -> bool {
        yes(self.call("sessionIsFree", json!([level])))
    }
    // The permission policy is read unrecorded: the parity driver replays the
    // router that predates it, and compares the calls.
    fn permission_policy(&self, _: &str) -> Option<SessionPolicy> {
        let said = self.scripted("sessionPolicy")?;
        Some(SessionPolicy { reviewing: yes(said["reviewing"].clone()), free: yes(said["free"].clone()) })
    }
    fn fixed_refusal(&self, _: &str, _: &str, _: &Value, _: bool, _: bool) -> Option<String> {
        self.scripted("fixedRefusal").and_then(opt_str)
    }
    async fn command_permit(&self, _: &str, _: &str, _: &str, _: &Value) -> CommandPermit {
        match self.scripted("commandPermit") {
            Some(Value::Bool(true)) => CommandPermit::Taken,
            Some(_) => CommandPermit::Refused(" Ask."),
            None => CommandPermit::Refused(""),
        }
    }
    async fn review_permission(&self, _: &str, _: &str, _: &Value) -> Reviewed {
        let said = self.scripted("reviewPermission").unwrap_or_default();
        let reason = said["reason"].as_str().unwrap_or("").to_string();
        match said["verdict"].as_str() {
            Some("allow") => Reviewed::Allow,
            Some("deny") => Reviewed::Deny(reason),
            _ => Reviewed::Flag(reason),
        }
    }
    fn is_card_session(&self, _: &str) -> bool {
        self.scripted("isCardSession").is_some_and(yes)
    }
    fn add_project_tool_grant(&self, _: &str, _: &str) -> bool {
        false
    }
    async fn is_verified_person(&self, _request: &RequestInfo) -> bool {
        yes(self.call("isVerifiedPerson", json!([])))
    }
    fn person_only_body(&self, what: &str) -> Value {
        self.call("personOnlyBody", json!([what]))
    }
    fn author_label(&self, _request: &RequestInfo) -> Value {
        self.call("etichettaAutore", json!([]))
    }
    fn now_ms(&self) -> i64 {
        1_767_323_045_000
    }
    fn ask_leg_ms(&self) -> u64 {
        5
    }
    fn begin_ask(&self, sk: &str, now: i64, first: Option<&str>) {
        self.record("beginAsk", json!([sk, now, first]));
    }
    fn end_ask(&self, sk: &str) {
        self.record("endAsk", json!([sk]));
    }
    fn forget_buffered_answer(&self, sk: &str, texts: Value) {
        self.record("forgetBufferedAnswer", json!([sk, { "questions": texts }]));
    }
    fn question_texts(&self, call: &Value) -> Value {
        self.call("questionTexts", json!([call]))
    }
    fn answer_recorded_on_row(&self, rows: &[Value], questions: &Value) -> Option<Value> {
        some(self.call("answerRecordedOnRow", json!([rows, questions])))
    }
    async fn wait_for_answer(&self, sk: &str, timeout_ms: Option<f64>, texts: Value) -> Result<Value, WaitError> {
        waited(self.call("waitForAnswer", json!([sk, timeout_ms, texts])))
    }
    fn outbound_hold_of_session(&self, sk: &str) -> bool {
        yes(self.call("outboundHoldOfSession", json!([sk])))
    }
    fn route_ask_to_task_thread(&self, sk: &str, questions: &Value, comment: &CardComment<'_>) -> Result<Option<RoutedAsk>, String> {
        let routed = thrown(self.call("routeAskToTaskThread", json!([sk, questions])))?;
        if let Some(args) = routed.get("comment") {
            let written = comment(args);
            self.record("commented", json!([written]));
        }
        Ok(some(routed).map(|r| RoutedAsk {
            created: yes(r["created"].clone()),
            ask_id: opt_str(r["askId"].clone()),
            busy_session: opt_str(r["busy"]["sessionKey"].clone()),
        }))
    }
    fn clear_routed_ask(&self, id: &str) {
        self.record("clearRoutedAsk", json!([id]));
    }
    fn close_routed_ask(&self, id: &str, _comment: &CardComment<'_>) {
        self.record("closeRoutedAsk", json!([id]));
    }
    fn is_path_allowed(&self, path: &str) -> bool {
        yes(self.call("isPathAllowed", json!([path])))
    }
    fn add_task_comment(&self, comment: Value) -> Result<Option<Value>, String> {
        thrown(self.call("addComment", json!([comment]))).map(some)
    }
    fn get_task(&self, task: &str, project: &str) -> Result<Option<Value>, String> {
        thrown(self.call("getTask", json!([task, { "projectId": project }]))).map(some)
    }
    fn take_buffered_decision(&self, sk: &str, tool: &str) -> Option<String> {
        opt_str(self.call("takeBufferedDecision", json!([sk, tool])))
    }
    fn grant_allows(&self, _: &str, tool: &str) -> bool {
        self.call("decideGrantForTool", json!([tool])) == "allow"
    }
    fn begin_permission(&self, sk: &str, tool: &str, label: &str) -> bool {
        yes(self.call("beginPermission", json!([sk, tool, label])))
    }
    fn cancel_permission(&self, sk: &str, tool: &str, reason: &str) {
        self.record("cancelPermission", json!([sk, tool, reason]));
    }
    fn permission_age_ms(&self, sk: &str, tool: &str) -> Option<i64> {
        self.call("permissionAgeMs", json!([sk, tool])).as_i64()
    }
    fn alias_permission(&self, sk: &str, tool: &str, alias: &str) {
        self.record("aliasPermission", json!([sk, tool, alias]));
    }
    fn resolve_pending_permission(&self, sk: &str, tool: &str) -> Option<String> {
        opt_str(self.call("resolvePendingPermission", json!([sk, tool])))
    }
    fn deliver_decision(&self, sk: &str, open: &str, decision: &str) {
        self.record("deliverDecision", json!([sk, open, decision]));
    }
    fn allow_pending_permissions(&self, sk: &str) -> Vec<Value> {
        list(self.call("allowPendingPermissions", json!([sk])))
    }
    async fn wait_for_decision(&self, sk: &str, tool: &str, timeout_ms: Option<f64>) -> Result<String, WaitError> {
        waited(self.call("waitForDecision", json!([sk, tool, timeout_ms]))).map(|v| opt_str(v).unwrap_or_default())
    }
    fn flush_turn_body(&self, sk: &str) {
        self.record("flushTurnBody", json!([sk]));
    }
    fn decode_col(&self, value: &Value) -> Value {
        value.clone()
    }
    fn decide_permission_paint(&self, row: Option<&Value>, tool: &str, name: &str) -> PermissionPaint {
        let v = self.call("decidePermissionPaint", json!([row, tool, name]));
        PermissionPaint {
            target_id: opt_str(v["targetId"].clone()).unwrap_or_default(),
            alias_to: opt_str(v["aliasTo"].clone()),
            already_painted: yes(v["alreadyPainted"].clone()),
        }
    }
    fn tool_name_on_row(&self, row: &Value, tool: &str) -> Option<String> {
        opt_str(self.call("toolNameOnRow", json!([row, tool])))
    }
    fn is_permission_decision(&self, value: &Value) -> bool {
        matches!(value.as_str(), Some("allow" | "allow_always" | "allow_always_project" | "deny" | "allow_free"))
    }
    fn cli_decision_for(&self, decision: &str) -> String {
        if decision == "allow_free" || decision == "allow_always_project" { "allow".into() } else { decision.into() }
    }
    fn decision_frees_session(&self, decision: &str) -> bool {
        decision == "allow_free"
    }
    fn switch_session_to_free(&self, sk: &str) -> Option<Value> {
        some(self.call("switchSessionToFree", json!([sk])))
    }
    fn log_activity(&self, entry: Value) {
        self.record("logActivity", json!([entry]));
    }
    fn add_tool_grant(&self, pattern: &str, sk: Option<&str>) -> bool {
        yes(self.call("addToolGrant", json!([pattern, sk])))
    }
    fn list_tool_grants(&self) -> Value {
        self.call("listToolGrants", json!([]))
    }
    fn remove_tool_grant(&self, pattern: &str) -> Value {
        self.call("removeToolGrant", json!([pattern]))
    }
}

impl ToolResponsePorts for Scripted {
    fn now_ms(&self) -> i64 {
        1_767_323_045_000
    }
    fn clean_approve_task_ids(&self, ids: &[String]) -> Vec<String> {
        strings(self.call("cleanApproveTaskIds", json!([ids])))
    }
    fn approvable_cards(&self, sk: &str, ids: &[String]) -> Option<Value> {
        some(self.call("approvableCards", json!([sk, ids])))
    }
    fn askable_jobs(&self, ids: &[String], asked_at: Option<f64>) -> Option<Result<Vec<Value>, String>> {
        some(self.call("askableJobs", json!([ids, asked_at]))).map(|jobs| Ok(list(jobs)))
    }
    fn switch_jobs_on(&self, ids: &[String], asked_at: Option<f64>, _request: &RequestInfo) -> Result<Vec<Value>, String> {
        thrown(self.call("switchJobsOn", json!([ids, asked_at]))).map(list)
    }
    fn grant_command(&self, sk: &str, _tool: &str, approved: &topics_server_shared::server::command_permit::ApprovedCommand, _lands: &Value) -> bool {
        self.call("grantCommand", json!([sk, approved.command, approved.cwd])) != json!(false)
    }
    fn is_person_for_own_setting(&self, _request: &RequestInfo) -> bool {
        yes(self.call("isPersonForOwnSetting", json!([])))
    }
    fn is_signed_by_person(&self, _request: &RequestInfo) -> bool {
        yes(self.call("isSignedByPerson", json!([])))
    }
    fn person_can_sign(&self) -> bool {
        yes(self.call("personCanSign", json!([])))
    }
    fn saving_hold_answer(&self, sk: &str, tool: &str, answers: &Value) -> Option<Option<Value>> {
        let owns = yes(self.call("savingOwns", json!([sk, tool])));
        owns.then(|| some(self.call("savingAnswer", json!([sk, tool, answers]))))
    }
    fn row_carrying_ask(&self, rows: &[Value], tool: &str) -> Option<String> {
        opt_str(self.call("rowCarryingAsk", json!([rows, tool])))
    }
    fn stored_tool_call(&self, rows: &[Value], tool: &str) -> Option<Value> {
        some(self.call("storedToolCall", json!([rows, tool])))
    }
    fn patch_live_tool(&self, sk: &str, tool: &str, patch: Value) {
        self.record("patchLiveTool", json!([sk, tool, patch]));
    }
    fn answers_confirm(&self, answers: &Value) -> bool {
        yes(self.call("answersConfirm", json!([answers])))
    }
    fn is_outbound_confirmation_tool(&self, name: &str) -> bool {
        yes(self.call("isOutboundConfirmationTool", json!([name])))
    }
    fn outbound_hold_of_session(&self, sk: &str) -> bool {
        yes(self.call("outboundHoldOfSession", json!([sk])))
    }
    fn is_person_by_interface(&self, _request: &RequestInfo) -> bool {
        yes(self.call("isPersonByInterface", json!([])))
    }
    fn person_only_body(&self, what: &str) -> Value {
        self.call("personOnlyBody", json!([what]))
    }
    fn ask_still_polled(&self, sk: &str) -> bool {
        yes(self.call("askStillPolled", json!([sk])))
    }
    fn has_pending_ask(&self, sk: &str) -> bool {
        yes(self.call("hasPendingAsk", json!([sk])))
    }
    fn answer_mail_from_chat(&self, sk: &str, tool: &str, questions: &[String], said: &str) -> String {
        opt_str(self.call("answerMailFromChat", json!([sk, tool, questions, said]))).unwrap_or_default()
    }
    fn open_ask_identity(&self, sk: &str) -> Option<Value> {
        some(self.call("openAskIdentity", json!([sk])))
    }
    fn live_question_call_id(&self, rows: &[Value], questions: &Value) -> Option<String> {
        opt_str(self.call("liveQuestionCallId", json!([rows, questions])))
    }
    fn route_answer(&self, question: Value) -> String {
        opt_str(self.call("routeAnswer", json!([question]))).unwrap_or_default()
    }
    fn ask_not_current_line(&self) -> String {
        "not current".into()
    }
    fn queue_owed_answer(&self, sk: &str, tool: &str, row: &str, patch: Value) {
        self.update_tool_call_fields(sk, tool, patch.clone(), row);
        self.patch_live_tool(sk, tool, patch);
        self.record("markAnswerOwed", json!([{ "toolCallId": tool, "sessionKey": sk, "rowId": row }]));
    }
    fn enqueue_answer(&self, owed: Value) {
        self.record("enqueue", json!([owed]));
    }
    fn question_texts(&self, call: &Value) -> Value {
        self.call("questionTexts", json!([call]))
    }
    /// Not in the recorded cases: Bun left the question open on the card.
    fn answered_without_asker(&self, _sk: &str, _call: &Value) {}
    fn answer_as_next_message(&self, texts: Value, answers: &Value) -> String {
        opt_str(self.call("answerAsNextMessage", json!([texts, answers]))).unwrap_or_default()
    }
    fn can_approve_cards(&self) -> bool {
        self.call("canApproveCards", json!([])) != false
    }
    fn approvals_in_answer(&self, args: &Value, answers: &Value) -> Vec<Value> {
        list(self.call("approvalsInAnswer", json!([args, answers])))
    }
    fn approval_comment(&self, approval: &Value, topic: Option<&str>) -> String {
        opt_str(self.call("approvalComment", json!([approval, topic]))).unwrap_or_default()
    }
    async fn approve_card_as_person(&self, request: Value) -> Result<Value, String> {
        thrown(self.call("approveCardAsPerson", json!([request])))
    }
    fn deliver_answer(&self, sk: &str, answers: Value, binding: AnswerBinding) {
        let mut said = json!({ "toolCallId": binding.tool_call_id });
        if let Some(questions) = &binding.questions {
            said["questions"] = questions.clone();
        }
        self.record("deliverAnswer", json!([sk, answers, said]));
        self.lock().bindings.push(binding);
    }
    fn clear_pending_input(&self, _topic: Option<&Value>, sk: &str, tool: &str) {
        self.record("clearPendingInput", json!([sk, tool]));
    }
    fn is_plan_approval_answer(&self, response: &Value) -> bool {
        yes(self.call("isPlanApprovalAnswer", json!([response])))
    }
    fn provider_of(&self, topic: Option<&Value>) -> ResumeProvider {
        let v = self.call("resolveProvider", json!([topic]));
        ResumeProvider {
            name: opt_str(v["name"].clone()).unwrap_or_default(),
            connected: yes(v["connected"].clone()),
            can_resume: yes(v["canResume"].clone()),
        }
    }
    async fn resume_with_tool_response(&self, _topic: Option<&Value>, sk: &str, tool: &str, response: Value) -> Result<(), String> {
        thrown(self.call("resumeWithToolResponse", json!([sk, tool, response]))).map(|_| ())
    }
}

impl TerminalState for Scripted {
    fn session(&self, id: &str) -> Option<TerminalSession> {
        serde_json::from_value(some(self.call("sessionsGet", json!([id])))?).ok()
    }
    fn sessions(&self) -> Vec<TerminalSession> {
        list(self.call("sessionsValues", json!([]))).into_iter().filter_map(|v| serde_json::from_value(v).ok()).collect()
    }
    fn put_session(&self, session: TerminalSession) {
        self.record("sessionsSet", json!([session]));
    }
    fn broadcast_terminal_sessions(&self) {
        self.record("broadcastTerminalSessions", json!([]));
    }
}

impl BridgeMessagePorts for Scripted {
    fn now_ms(&self) -> i64 {
        1_767_323_045_000
    }
    fn date_ms(&self, _text: &str) -> Option<i64> {
        self.call("dateMs", json!([])).as_i64()
    }
    fn settle_pending_create(&self, id: &Value, pid: &Value) {
        self.record("pendingSettle", json!([id, pid]));
    }
    fn has_pending_create(&self, id: &str) -> bool {
        yes(self.call("pendingHas", json!([id])))
    }
    fn fail_pending_create(&self, id: &str, error: &str) {
        self.record("pendingFail", json!([id, error]));
    }
    fn fail_all_pending_creates(&self, error: &str) {
        self.record("pendingFailAll", json!([error]));
    }
    fn recycle_bridge(&self, reason: &str) {
        self.record("recycleBridge", json!([reason]));
    }
    fn last_visible_sig(&self, id: &str) -> Value {
        self.call("lastVisibleSig", json!([id]))
    }
    fn set_last_visible_sig(&self, id: &str, sig: Value) {
        self.record("setLastVisibleSig", json!([id, sig]));
    }
    fn classify_frame(&self, previous: &Value, data: &Value) -> (bool, Value) {
        let v = self.call("classifyFrame", json!([previous, data]));
        (yes(v["cosmetic"].clone()), v["sig"].clone())
    }
    fn last_input_at(&self, id: &str) -> Option<i64> {
        self.call("lastInputAt", json!([id])).as_i64()
    }
    fn last_resize_at(&self, id: &str) -> Option<i64> {
        self.call("lastResizeAt", json!([id])).as_i64()
    }
    fn is_input_echo(&self, since: Option<i64>) -> bool {
        yes(self.call("isInputEcho", json!([since])))
    }
    fn is_resize_repaint(&self, since: Option<i64>) -> bool {
        yes(self.call("isResizeRepaint", json!([since])))
    }
    fn take_baseline_frame(&self, id: &str) -> bool {
        yes(self.call("takeBaselineFrame", json!([id])))
    }
    fn counts_as_activity(&self, baseline: bool, cosmetic: bool, input_echo: bool, resize_echo: bool) -> bool {
        yes(self.call(
            "countsAsActivity",
            json!([{ "baseline": baseline, "cosmetic": cosmetic, "inputEcho": input_echo, "resizeEcho": resize_echo }]),
        ))
    }
    fn mark_terminal_activity(&self, id: &str) {
        self.record("markTerminalActivity", json!([id]));
    }
    fn clear_terminal_activity(&self, id: &str) {
        self.record("clearTerminalActivity", json!([id]));
    }
    fn note_pty_activity(&self, id: &str) {
        self.record("notePtyActivity", json!([id]));
    }
    fn note_dormant(&self, id: &str) {
        self.record("noteDormant", json!([id]));
    }
    fn note_pty_crash(&self, id: &str, code: Value) {
        self.record("notePtyCrash", json!([id, code]));
    }
    fn drop_tracker_session(&self, id: &str) {
        self.record("dropTerminalSession", json!([id]));
    }
    fn sockets(&self, id: &str) -> Option<Vec<u64>> {
        some(self.call("sockets", json!([id]))).map(|v| list(v).iter().filter_map(Value::as_u64).collect())
    }
    fn socket_may_compress(&self, socket: u64) -> bool {
        yes(self.call("socketMayCompress", json!([socket])))
    }
    fn should_compress_frame(&self, bytes: usize, remote: bool) -> bool {
        yes(self.call("shouldCompressFrame", json!([{ "type": null, "bytes": bytes, "remote": remote }])))
    }
    fn send_to_socket(&self, socket: u64, data: &Value, compress: bool) -> bool {
        yes(self.call("send", json!([socket, data, compress])))
    }
    fn drop_socket(&self, id: &str, socket: u64) {
        self.record("dropSocket", json!([id, socket]));
    }
    fn close_socket(&self, socket: u64, code: u16, reason: &str) {
        self.record("close", json!([socket, code, reason]));
    }
    fn drop_sockets(&self, id: &str) {
        self.record("dropSockets", json!([id]));
    }
    fn dormant_close_code(&self) -> u16 {
        4001
    }
    fn encode_exit_reason(&self, verdict: &str, code: &Value) -> String {
        format!("{verdict}:{code}")
    }
    fn take_orphaned_for_test(&self, id: &str) -> bool {
        yes(self.call("orphanedDelete", json!([id])))
    }
    fn delete_session(&self, id: &str) {
        self.record("sessionsDelete", json!([id]));
    }
    fn cleanup_mcp_config(&self, id: &str) {
        self.record("cleanupMcpConfigForSession", json!([id]));
    }
    fn is_reloading(&self, id: &str) -> bool {
        yes(self.call("isReloading", json!([id])))
    }
    fn take_parked_by_server(&self, id: &str) -> bool {
        yes(self.call("parkedDelete", json!([id])))
    }
    fn recorded_exit_code(&self, code: &Value, parked: bool) -> Value {
        self.call("recordedExitCode", json!([code, parked]))
    }
    fn settle_exited_session_row(&self, id: &str, resumable: bool, code: &Value) {
        self.record("settleExitedSessionRow", json!([{ "id": id, "resumable": resumable, "exitCode": code }]));
    }
    fn cascade_kill_children(&self, id: &str, reason: &str) {
        self.record("cascadeKillChildren", json!([id, reason]));
    }
    fn report_child_end(&self, session: &TerminalSession, code: Option<f64>, how: &str) {
        self.record("reportChildEnd", json!([session.id, code.map(|c| c as i64), how]));
    }
    fn terminal_exited(&self, id: &str, ok: bool) {
        self.record("terminalExited", json!([id, ok]));
    }
    fn handle_list_response(&self, sessions: Value) {
        self.record("handleListResponse", json!([sessions]));
    }
    fn resolve_buffer_request(&self, id: &str, data: Vec<u8>) {
        self.record("bufferCallbacks", json!([id, data]));
    }
    fn note_bridge_pong(&self) {
        self.record("noteBridgePong", json!([]));
    }
    fn set_bridge_implementation(&self, implementation: &str) {
        self.record("setActiveBridgeImplementation", json!([implementation]));
    }
    fn disarm_bridge_recycle(&self) {
        self.record("disarmBridgeRecycle", json!([]));
    }
    fn bridge_outside_gui_session(&self, session: &Value) -> bool {
        yes(self.call("bridgeOutsideGuiSession", json!([session])))
    }
}

impl SessionCreatePorts for Scripted {
    fn now_ms(&self) -> i64 {
        1_767_323_045_000
    }
    fn new_uuid(&self) -> String {
        "00000000-0000-4000-8000-0000000000aa".into()
    }
    fn is_windows(&self) -> bool {
        yes(self.call("isWindows", json!([])))
    }
    fn env_var(&self, name: &str) -> Option<String> {
        opt_str(self.call(&format!("env:{name}"), json!([])))
    }
    fn home_dir(&self) -> String {
        "/home/fake".into()
    }
    fn real_home(&self) -> String {
        "/home/real".into()
    }
    fn augment_path(&self) -> String {
        "/augmented/bin".into()
    }
    fn which(&self, name: &str) -> bool {
        yes(self.call("which", json!([name])))
    }
    fn get_subagent(&self, id: &str) -> Option<Value> {
        some(self.call("getSubagent", json!([id])))
    }
    fn set_subagent_state(&self, id: &str, state: &str) {
        self.record("setSubagentState", json!([id, state]));
    }
    fn resolve_claude_bin(&self) -> Option<String> {
        opt_str(self.call("resolveClaudeBin", json!([])))
    }
    fn resolve_codex_bin(&self) -> Option<String> {
        opt_str(self.call("resolveCodexBin", json!([])))
    }
    fn resolve_kimi_bin(&self) -> Option<String> {
        opt_str(self.call("resolveKimiBin", json!([])))
    }
    fn resolve_muse_bin(&self) -> Option<String> {
        opt_str(self.call("resolveMuseBin", json!([])))
    }
    fn restore_swept_transcript(&self, cwd: &str, claude: &str, label: &str) {
        self.record("restoreSweptTranscript", json!([cwd, claude, label]));
    }
    fn write_mcp_config(&self, id: &str) -> Result<Option<Value>, String> {
        thrown(self.call("writeMcpConfigForSession", json!([id]))).map(some)
    }
    fn pane_effort(&self, topic: Option<&str>) -> Value {
        self.call("resolveClaudeEffort", json!([topic]))
    }
    fn claude_pane_args(&self, input: Value) -> Vec<String> {
        strings(self.call("claudePaneArgs", json!([input])))
    }
    fn codex_rollout_exists(&self, id: &str) -> bool {
        yes(self.call("codexRolloutExists", json!([id])))
    }
    fn codex_rollout_path(&self, id: &str) -> Option<String> {
        opt_str(self.call("codexRolloutPath", json!([id])))
    }
    fn codex_reasoning_effort(&self) -> Option<String> {
        opt_str(self.call("resolveCodexReasoningEffort", json!([])))
    }
    fn discover_codex_session_id(&self, cwd: &str, since: i64) -> Option<String> {
        opt_str(self.call("discoverCodexSessionId", json!([{ "cwd": cwd, "sinceMs": since }])))
    }
    async fn create_pty(&self, message: Value) -> Result<Option<u32>, String> {
        thrown(self.call("createPty", json!([message]))).map(|v| v.as_u64().and_then(|n| u32::try_from(n).ok()))
    }
    fn is_agent_workspace(&self, cwd: &str, parent: Option<&str>, home: &str) -> bool {
        yes(self.call("isAgentWorkspace", json!([cwd, parent, home])))
    }
    fn lower_priority(&self, pid: u32) {
        self.record("lowerPriority", json!([pid]));
    }
    fn persist_session(&self, row: Value) -> Result<(), String> {
        thrown(self.call("insertSession", json!([row]))).map(|_| ())
    }
    fn persist_resume_pointer(&self, id: &str, claude: &str) -> Result<(), String> {
        thrown(self.call("updateResumePointer", json!([[claude, id]]))).map(|_| ())
    }
    fn persist_auto_name(&self, id: &str, name: &str) -> Result<(), String> {
        thrown(self.call("updateAutoName", json!([[name, id]]))).map(|_| ())
    }
    fn register_terminal_session(&self, claude: &str, cwd: &str) {
        self.record("registerTerminalSession", json!([claude, { "cwd": cwd }]));
    }
    fn claude_transcript_path(&self, cwd: &str, claude: &str) -> String {
        opt_str(self.call("claudeTranscriptPath", json!([cwd, claude]))).unwrap_or_default()
    }
    fn claude_session_title(&self, path: &str) -> Option<String> {
        opt_str(self.call("deriveClaudeSessionTitle", json!([path])))
    }
    fn codex_session_title(&self, path: &str) -> Option<String> {
        opt_str(self.call("deriveCodexSessionTitle", json!([path])))
    }
    fn discover_opencode_session_id(&self, cwd: &str, since: i64) -> Option<String> {
        opt_str(self.call("discoverOpencodeSessionId", json!([{ "cwd": cwd, "sinceMs": since }])))
    }
    fn opencode_session_title(&self, id: &str) -> Option<String> {
        opt_str(self.call("deriveOpencodeSessionTitle", json!([id])))
    }
    fn date_ms(&self, _text: &str) -> Option<i64> {
        self.call("dateMs", json!([])).as_i64()
    }
}
