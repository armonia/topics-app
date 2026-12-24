//! What this crate needs from the other cards, one trait per area. The wiring
//! is not ours: the tests use fakes.

// ---- approvals: permission.ts and topics-tool-response.ts --------------------

/// A leg of a rendez-vous that ended without a value.
#[derive(Debug, Clone)]
pub struct WaitError {
    /// The leg expired (`code === "timeout"`): the wait is still open.
    pub timeout: bool,
    pub message: String,
}

/// What is read off an incoming request to know who is pressing.
#[derive(Debug, Clone, Default)]
pub struct RequestInfo {
    pub method: String,
    /// Path with its query.
    pub target: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

/// `decidePermissionPaint` of `server/lib/permission-paint.ts`.
#[derive(Debug, Clone)]
pub struct PermissionPaint {
    pub target_id: String,
    pub alias_to: Option<String>,
    pub already_painted: bool,
}

/// `routeAskToTaskThread` of `server/services/board-ask-routing.ts`.
#[derive(Debug, Clone, Default)]
pub struct RoutedAsk {
    pub created: bool,
    pub ask_id: Option<String>,
    /// The session of the question already holding the card, when it is taken.
    pub busy_session: Option<String>,
}

/// The board comment a routed question writes.
pub type CardComment<'a> = dyn Fn(&serde_json::Value) -> Option<String> + 'a;

/// What both approval routes read from the chat.
pub trait ChatRows: Send + Sync + 'static {
    fn is_global_orchestrator_session(&self, session_key: &str) -> bool;
    /// `ctx.getTopicBySessionKey`, as the API sends a topic.
    fn topic_by_session_key(&self, session_key: &str) -> Option<serde_json::Value>;
    /// `recentActiveRows`; the default window when `limit` is `None`.
    fn recent_active_rows(&self, session_key: &str, limit: Option<u32>) -> Result<Vec<serde_json::Value>, String>;
    fn row_carrying_tool(&self, rows: &[serde_json::Value], tool_call_id: &str) -> Option<String>;
    fn update_tool_call_fields(&self, session_key: &str, tool_call_id: &str, patch: serde_json::Value, row_id: &str);
    fn broadcast(&self, frame: serde_json::Value);
}

/// What `permission.ts` needs besides [`ChatRows`].
pub trait PermissionPorts: ChatRows {
    // Who and what the session is.
    fn spawned_child_of(&self, session_key: &str) -> bool;
    /// `ctx.isStreaming(sk)?.unattended`.
    fn stream_unattended(&self, session_key: &str) -> bool;
    /// `ctx.isStreaming(sk)?.messageId`.
    fn streaming_message_id(&self, session_key: &str) -> Option<String>;
    fn session_is_free(&self, autonomy_level: Option<&str>) -> bool;
    /// `isVerifiedPerson`: must be false when in doubt.
    fn is_verified_person(&self, request: &RequestInfo) -> impl std::future::Future<Output = bool> + Send;
    fn person_only_body(&self, what: &str) -> serde_json::Value;
    /// `etichettaAutore` of the identity of the request.
    fn author_label(&self, request: &RequestInfo) -> serde_json::Value;
    fn now_ms(&self) -> i64;

    // The ask rendez-vous (`ask-user-bridge.ts`).
    fn ask_leg_ms(&self) -> u64;
    fn begin_ask(&self, session_key: &str, now_ms: i64, first_question: Option<&str>);
    fn end_ask(&self, session_key: &str);
    fn forget_buffered_answer(&self, session_key: &str, question_texts: serde_json::Value);
    fn question_texts(&self, call: &serde_json::Value) -> serde_json::Value;
    fn answer_recorded_on_row(&self, rows: &[serde_json::Value], questions: &serde_json::Value) -> Option<serde_json::Value>;
    fn wait_for_answer(
        &self,
        session_key: &str,
        timeout_ms: Option<f64>,
        question_texts: serde_json::Value,
    ) -> impl std::future::Future<Output = Result<serde_json::Value, WaitError>> + Send;

    // The card thread.
    fn outbound_hold_of_session(&self, session_key: &str) -> bool;
    fn route_ask_to_task_thread(
        &self,
        session_key: &str,
        questions: &serde_json::Value,
        comment: &CardComment<'_>,
    ) -> Result<Option<RoutedAsk>, String>;
    fn clear_routed_ask(&self, ask_id: &str);
    /// `closeRoutedAsk` with the "question ended" line.
    fn close_routed_ask(&self, ask_id: &str, comment: &CardComment<'_>);
    fn is_path_allowed(&self, path: &str) -> bool;
    fn add_task_comment(&self, comment: serde_json::Value) -> Result<Option<serde_json::Value>, String>;
    fn get_task(&self, task_id: &str, project_id: &str) -> Result<Option<serde_json::Value>, String>;

    // The permission rendez-vous (`permission-bridge.ts`), grants and painting.
    fn take_buffered_decision(&self, session_key: &str, tool_use_id: &str) -> Option<String>;
    /// `decideGrantForTool(tool) === "allow"`.
    fn grant_allows(&self, tool_name: &str) -> bool;
    fn begin_permission(&self, session_key: &str, tool_use_id: &str, label: &str) -> bool;
    fn cancel_permission(&self, session_key: &str, tool_use_id: &str, reason: &str);
    fn permission_age_ms(&self, session_key: &str, tool_use_id: &str) -> Option<i64>;
    fn alias_permission(&self, session_key: &str, tool_use_id: &str, alias: &str);
    fn resolve_pending_permission(&self, session_key: &str, tool_call_id: &str) -> Option<String>;
    fn deliver_decision(&self, session_key: &str, open_id: &str, cli_decision: &str);
    /// The requests allowed, as `{toolUseId, rowIds}`.
    fn allow_pending_permissions(&self, session_key: &str) -> Vec<serde_json::Value>;
    fn wait_for_decision(
        &self,
        session_key: &str,
        tool_use_id: &str,
        timeout_ms: Option<f64>,
    ) -> impl std::future::Future<Output = Result<String, WaitError>> + Send;
    fn flush_turn_body(&self, session_key: &str);
    fn decode_col(&self, value: &serde_json::Value) -> serde_json::Value;
    fn decide_permission_paint(&self, row: Option<&serde_json::Value>, tool_use_id: &str, tool_name: &str) -> PermissionPaint;
    fn tool_name_on_row(&self, row: &serde_json::Value, tool_call_id: &str) -> Option<String>;
    fn is_permission_decision(&self, value: &serde_json::Value) -> bool;
    fn cli_decision_for(&self, decision: &str) -> String;
    fn decision_frees_session(&self, decision: &str) -> bool;
    /// `switchSessionToFree`: `{previous?, topic: {id}}`, `None` without a topic.
    fn switch_session_to_free(&self, session_key: &str) -> Option<serde_json::Value>;
    fn log_activity(&self, entry: serde_json::Value);
    fn add_tool_grant(&self, pattern: &str, session_key: Option<&str>) -> bool;
    fn list_tool_grants(&self) -> serde_json::Value;
    fn remove_tool_grant(&self, pattern: &str) -> serde_json::Value;
}

/// The provider of a topic, as far as resuming a paused tool goes.
#[derive(Debug, Clone)]
pub struct ProviderInfo {
    pub name: String,
    pub connected: bool,
    pub can_resume: bool,
}

/// The binding of an answer to the question it was clicked on.
pub struct AnswerBinding {
    pub tool_call_id: String,
    pub questions: Option<serde_json::Value>,
    /// Runs when no leg ever collects the answer.
    pub on_unclaimed: Box<dyn FnOnce(serde_json::Value) + Send>,
}

/// What `topics-tool-response.ts` needs besides [`ChatRows`].
pub trait ToolResponsePorts: ChatRows {
    fn now_ms(&self) -> i64;
    fn clean_approve_task_ids(&self, ids: &[String]) -> Vec<String>;
    /// `None`: there is no board to ask (`ctx.approvableCards` unset).
    fn approvable_cards(&self, session_key: &str, ids: &[String]) -> Option<serde_json::Value>;
    /// `None`: the saving hold does not own this panel. `Some(None)`: neither button.
    fn saving_hold_answer(&self, session_key: &str, tool_call_id: &str, answers: &serde_json::Value) -> Option<Option<serde_json::Value>>;
    fn row_carrying_ask(&self, rows: &[serde_json::Value], tool_call_id: &str) -> Option<String>;
    fn stored_tool_call(&self, rows: &[serde_json::Value], tool_call_id: &str) -> Option<serde_json::Value>;
    fn patch_live_tool(&self, session_key: &str, tool_call_id: &str, patch: serde_json::Value);
    fn answers_confirm(&self, answers: &serde_json::Value) -> bool;
    fn is_outbound_confirmation_tool(&self, name: &str) -> bool;
    fn outbound_hold_of_session(&self, session_key: &str) -> bool;
    /// `isPersonByInterface`: must be false when in doubt.
    fn is_person_by_interface(&self, request: &RequestInfo) -> bool;
    fn person_only_body(&self, what: &str) -> serde_json::Value;
    fn ask_still_polled(&self, session_key: &str) -> bool;
    fn has_pending_ask(&self, session_key: &str) -> bool;
    /// `empty`, `settled`, `mismatch`, `answered`, or anything else to go on.
    fn answer_mail_from_chat(&self, session_key: &str, tool_call_id: &str, questions: &[String], said: &str) -> String;
    /// `{toolCallId?, questions}` of the open ask.
    fn open_ask_identity(&self, session_key: &str) -> Option<serde_json::Value>;
    fn live_question_call_id(&self, rows: &[serde_json::Value], questions: &serde_json::Value) -> Option<String>;
    /// `routeAnswer`: `not-current`, `message` or a live delivery.
    fn route_answer(&self, question: serde_json::Value) -> String;
    fn ask_not_current_line(&self) -> String;
    /// One transaction: patch the row (and the live turn's copy) and record the answer as owed.
    fn queue_owed_answer(&self, session_key: &str, tool_call_id: &str, row_id: &str, patch: serde_json::Value);
    fn enqueue_answer(&self, owed: serde_json::Value);
    fn question_texts(&self, call: &serde_json::Value) -> serde_json::Value;
    fn answer_as_next_message(&self, question_texts: serde_json::Value, answers: &serde_json::Value) -> String;
    fn can_approve_cards(&self) -> bool;
    fn approvals_in_answer(&self, args: &serde_json::Value, answers: &serde_json::Value) -> Vec<serde_json::Value>;
    fn approval_comment(&self, approval: &serde_json::Value, topic_name: Option<&str>) -> String;
    fn approve_card_as_person(&self, request: serde_json::Value) -> impl std::future::Future<Output = Result<serde_json::Value, String>> + Send;
    fn deliver_answer(&self, session_key: &str, answers: serde_json::Value, binding: AnswerBinding);
    /// `clearPendingInput` of the topic's provider; errors are swallowed.
    fn clear_pending_input(&self, topic: Option<&serde_json::Value>, session_key: &str, tool_call_id: &str);
    fn is_plan_approval_answer(&self, response: &serde_json::Value) -> bool;
    fn provider_of(&self, topic: Option<&serde_json::Value>) -> ProviderInfo;
    fn resume_with_tool_response(
        &self,
        topic: Option<&serde_json::Value>,
        session_key: &str,
        tool_call_id: &str,
        response: serde_json::Value,
    ) -> impl std::future::Future<Output = Result<(), String>> + Send;
}

// ---- terminal: terminal-bridge-messages.ts and terminal-session-create.ts ----

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TerminalSession {
    pub id: String,
    pub name: String,
    pub name_source: String,
    pub created_at: String,
    pub cwd: String,
    pub command: String,
    pub cols: u32,
    pub rows: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic_id: Option<String>,
    #[serde(rename = "type")]
    pub kind: String,
    pub skip_permissions: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub claude_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pty_pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session_key: Option<String>,
}

/// The in-memory terminal state (`terminal-state.ts`) both files read.
pub trait TerminalState: Send + Sync + 'static {
    fn session(&self, id: &str) -> Option<TerminalSession>;
    fn sessions(&self) -> Vec<TerminalSession>;
    /// `sessions.set` plus, for a new one, an empty socket set.
    fn put_session(&self, session: TerminalSession);
    fn broadcast_terminal_sessions(&self);
}

/// What `terminal-bridge-messages.ts` needs.
pub trait BridgeMessagePorts: TerminalState {
    fn now_ms(&self) -> i64;
    /// `new Date(text).getTime()`, `None` for an invalid date.
    fn date_ms(&self, text: &str) -> Option<i64>;
    fn settle_pending_create(&self, id: &serde_json::Value, pid: &serde_json::Value);
    fn has_pending_create(&self, id: &str) -> bool;
    fn fail_pending_create(&self, id: &str, error: &str);
    fn fail_all_pending_creates(&self, error: &str);
    fn recycle_bridge(&self, reason: &str);

    // Activity (`terminal-activity.ts`, `lib/pty-activity.ts`).
    fn last_visible_sig(&self, id: &str) -> serde_json::Value;
    fn set_last_visible_sig(&self, id: &str, sig: serde_json::Value);
    /// `(cosmetic, sig)`.
    fn classify_frame(&self, previous: &serde_json::Value, data: &serde_json::Value) -> (bool, serde_json::Value);
    fn last_input_at(&self, id: &str) -> Option<i64>;
    fn last_resize_at(&self, id: &str) -> Option<i64>;
    fn is_input_echo(&self, since_ms: Option<i64>) -> bool;
    fn is_resize_repaint(&self, since_ms: Option<i64>) -> bool;
    /// `awaitingBaselineFrame.delete(id)`.
    fn take_baseline_frame(&self, id: &str) -> bool;
    fn counts_as_activity(&self, baseline: bool, cosmetic: bool, input_echo: bool, resize_echo: bool) -> bool;
    fn mark_terminal_activity(&self, id: &str);
    fn clear_terminal_activity(&self, id: &str);

    // The tracker (`_tracker?.…`).
    fn note_pty_activity(&self, claude_session_id: &str);
    fn note_dormant(&self, claude_session_id: &str);
    fn note_pty_crash(&self, claude_session_id: &str, exit_code: serde_json::Value);
    fn drop_tracker_session(&self, claude_session_id: &str);

    // The sockets of a pane, by an opaque id.
    fn sockets(&self, id: &str) -> Option<Vec<u64>>;
    fn socket_may_compress(&self, socket: u64) -> bool;
    fn should_compress_frame(&self, bytes: usize, remote: bool) -> bool;
    /// False when the send threw: the socket is then dropped.
    fn send_to_socket(&self, socket: u64, data: &serde_json::Value, compress: bool) -> bool;
    fn drop_socket(&self, id: &str, socket: u64);
    fn close_socket(&self, socket: u64, code: u16, reason: &str);
    fn drop_sockets(&self, id: &str);
    fn dormant_close_code(&self) -> u16;
    fn encode_exit_reason(&self, verdict: &str, exit_code: &serde_json::Value) -> String;

    // The end of a pane.
    fn take_orphaned_for_test(&self, id: &str) -> bool;
    fn delete_session(&self, id: &str);
    fn cleanup_mcp_config(&self, id: &str);
    fn is_reloading(&self, id: &str) -> bool;
    fn take_parked_by_server(&self, id: &str) -> bool;
    fn recorded_exit_code(&self, exit_code: &serde_json::Value, parked: bool) -> serde_json::Value;
    fn settle_exited_session_row(&self, id: &str, resumable: bool, exit_code: &serde_json::Value);
    fn cascade_kill_children(&self, id: &str, reason: &str);
    fn report_child_end(&self, session: &TerminalSession, exit_code: Option<f64>, how: &str);
    fn terminal_exited(&self, id: &str, ok: bool);

    fn handle_list_response(&self, sessions: serde_json::Value);
    fn resolve_buffer_request(&self, id: &str, data: Vec<u8>);
    fn note_bridge_pong(&self);
    fn set_bridge_implementation(&self, implementation: &str);
    fn disarm_bridge_recycle(&self);
    /// `bridgeOutsideGuiSession(session, guiSessionName)`.
    fn bridge_outside_gui_session(&self, session: &serde_json::Value) -> bool;
}

/// What `terminal-session-create.ts` needs.
pub trait SessionCreatePorts: TerminalState {
    fn now_ms(&self) -> i64;
    fn new_uuid(&self) -> String;
    fn is_windows(&self) -> bool;
    fn env_var(&self, name: &str) -> Option<String>;
    fn home_dir(&self) -> String;
    fn real_home(&self) -> String;
    fn augment_path(&self) -> String;
    fn which(&self, name: &str) -> bool;

    fn get_subagent(&self, id: &str) -> Option<serde_json::Value>;
    fn set_subagent_state(&self, id: &str, state: &str);
    fn resolve_claude_bin(&self) -> Option<String>;
    fn resolve_codex_bin(&self) -> Option<String>;
    fn resolve_kimi_bin(&self) -> Option<String>;
    fn resolve_muse_bin(&self) -> Option<String>;
    fn restore_swept_transcript(&self, cwd: &str, claude_session_id: &str, label: &str);
    /// `{path, strict}` of the MCP bridge config.
    fn write_mcp_config(&self, id: &str) -> Result<Option<serde_json::Value>, String>;
    /// `resolveClaudeEffort(topicEffortFor(db, topicId))`.
    fn pane_effort(&self, topic_id: Option<&str>) -> serde_json::Value;
    /// `claudePaneArgs`.
    fn claude_pane_args(&self, input: serde_json::Value) -> Vec<String>;
    fn codex_rollout_exists(&self, id: &str) -> bool;
    fn codex_rollout_path(&self, id: &str) -> Option<String>;
    fn codex_reasoning_effort(&self) -> Option<String>;
    fn discover_codex_session_id(&self, cwd: &str, since_ms: i64) -> Option<String>;

    /// Waits for the bridge's ack of a create: the pid. Cancels the wait on failure.
    fn create_pty(&self, message: serde_json::Value) -> impl std::future::Future<Output = Result<Option<u32>, String>> + Send;
    fn is_agent_workspace(&self, cwd: &str, parent_session_key: Option<&str>, home: &str) -> bool;
    fn lower_priority(&self, pid: u32);
    /// `INSERT OR REPLACE INTO terminal_sessions`, through its one writer.
    fn persist_session(&self, row: serde_json::Value) -> Result<(), String>;
    fn persist_resume_pointer(&self, id: &str, claude_session_id: &str) -> Result<(), String>;
    fn persist_auto_name(&self, id: &str, name: &str) -> Result<(), String>;
    fn register_terminal_session(&self, claude_session_id: &str, cwd: &str);

    fn claude_transcript_path(&self, cwd: &str, claude_session_id: &str) -> String;
    fn claude_session_title(&self, path: &str) -> Option<String>;
    fn codex_session_title(&self, path: &str) -> Option<String>;
    fn discover_opencode_session_id(&self, cwd: &str, since_ms: i64) -> Option<String>;
    fn opencode_session_title(&self, opencode_session_id: &str) -> Option<String>;
    fn date_ms(&self, text: &str) -> Option<i64>;
}
