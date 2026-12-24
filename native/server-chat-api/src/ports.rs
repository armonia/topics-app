//! What this crate needs from the other cards, one trait per area. The wiring
//! is not ours: the tests use fakes.

// ---- intake: POST /api/chat up to the provider call, steer, fallback -------

use serde_json::Value;

/// The part of a provider the intake reads.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ProviderInfo {
    pub name: String,
    pub connected: bool,
    /// `capabilities.has('streaming')`.
    pub streaming: bool,
    pub can_reattach: bool,
    pub can_adopt_woken: bool,
    pub default_model: Option<String>,
    /// Has `streamHTTP`; without it the fallback calls `complete`.
    pub has_stream_http: bool,
}

/// Why `resolveProvider` threw.
#[derive(Debug, Clone)]
pub enum ResolveError {
    /// `TopicsRoutingIncompatibleError`.
    RoutingIncompatible { message: String, code: String, provider: Option<String> },
    Other(String),
}

/// What `provider.streamHTTP` answered.
#[derive(Debug, Clone, Default)]
pub struct HttpReply {
    pub status: u16,
    pub content_type: String,
    /// Read when the answer is an error or JSON; a stream stays with the port.
    pub text: String,
}

/// Every function of another card the intake calls. Values are the JSON shapes
/// of the TypeScript side (camelCase). A `None` argument is `undefined` there.
#[allow(async_fn_in_trait)]
pub trait IntakePort {
    // the request
    fn is_internal(&self) -> bool;
    fn agent_auth_ok(&self) -> bool;
    fn request_identity(&self) -> Value;
    fn parse_sender(&self, raw: &Value) -> Option<Value>;
    fn sender_allowed(&self, identity: &Value) -> bool;
    fn author_for_sender(&self, sender: &Value) -> Result<Value, String>;
    fn author_from_identity(&self, identity: &Value) -> Option<Value>;

    // topics and projects
    fn topic_by_session_key(&self, key: &str) -> Option<Value>;
    fn topic_by_id(&self, id: &str) -> Option<Value>;
    fn save_topic(&self, topic: &Value);
    fn touch_topic_activity(&self, id: &str, updated_at: &str) -> Option<Value>;
    fn update_unread_count(&self, id: &str);
    fn worktree_archived(&self, worktree_id: &str) -> bool;
    fn running_task_owns_topic(&self, topic_id: &str) -> bool;
    fn is_global_orchestrator_topic(&self, topic_id: &str) -> bool;
    fn is_eligible_orchestrator_session(&self, key: &str) -> bool;
    fn project_id_of_topic(&self, topic_id: Option<&str>) -> Option<String>;
    fn resolve_topic_cwd(&self, topic: &Value) -> Option<String>;
    fn auto_bind_project(&self, topic: &Value);
    fn detect_localhost_auto_nav(&self, content: &str, topic: Option<&Value>);
    fn forget_browser_navigation(&self, topic_id: &str);
    /// `(dir, already_exists)`.
    fn scaffold_project(&self, name: &str) -> Result<(String, bool), String>;
    fn bind_topic_to_project(&self, topic_id: &str, dir: &str);
    /// `resolveProjectRef(arg, { trustRawPaths: true })`.
    fn resolve_project_ref(&self, arg: &str) -> Option<String>;
    fn workspace_projects(&self) -> Vec<String>;

    // frames
    fn broadcast_all(&self, frame: Value);
    fn broadcast_to_topic(&self, topic_id: &str, frame: Value);

    // attention and background work
    fn classify_turn_end(&self, frame: &Value) -> Value;
    fn attention_turn_started(&self, topic_id: &str, dispatched: bool, archived: bool);
    fn attention_turn_ended(&self, topic_id: &str, end: Value);
    /// `provider.attentionBackground`, else the session probes; `None` when neither can tell.
    fn background_of(&self, provider: &str, key: &str) -> Option<Value>;
    fn command_wake_state(&self, key: &str, own_wake: Option<&str>) -> String;
    fn subagent_wake_state(&self, key: &str) -> String;
    fn external_waits(&self, key: &str) -> Value;
    fn with_command_task(&self, tasks: Value, state: &str, at: &str) -> Value;
    fn with_subagent_task(&self, tasks: Value, state: &str, at: &str) -> Value;
    fn with_external_waits(&self, tasks: Value, waits: &Value) -> Value;

    // rows
    /// The stored message. `Err` carries the database message.
    fn append_local_message(&self, key: &str, role: &str, content: &Value, author: Option<&Value>, blocks: Option<&Value>, client_message_id: Option<&str>) -> Result<Value, String>;
    fn update_last_message(&self, key: &str, updates: Value, row_id: &str) -> Option<Value>;
    fn create_partial_message(&self, key: &str) -> Value;
    fn discard_if_empty_turn(&self, key: &str, row: Option<&Value>) -> Option<String>;
    fn add_tool_call(&self, key: &str, call: Value, row_id: &str);
    fn update_tool_call_result(&self, key: &str, tool_call_id: &str, result: &str, row_id: &str);
    fn update_tool_call_fields(&self, key: &str, tool_call_id: &str, patch: Value, row_id: Option<&str>);
    /// `UPDATE messages SET content = ?, partial = 0, end_reason = 'error'`; content only when given.
    fn close_crashed_row(&self, row_id: &str, content: Option<&str>);
    fn crashed_turn_notice(&self, row_id: &str, error: &str) -> Option<String>;
    fn short_error_detail(&self, error: &str) -> String;
    fn held_user_row_exists(&self, row_id: &str, key: &str) -> bool;
    fn row_stored_under_key(&self, key: &str, message_key: &str) -> Option<String>;
    fn key_taken_by(&self, error: &str, key: &str, message_key: Option<&str>) -> Option<String>;
    fn user_row_marks(&self, input: Value) -> Option<Value>;
    fn repeated_row_marks(&self, key: &str, content: &Value) -> Value;
    fn note_resend_copy(&self, key: &str, resend_of: &str, row_id: &str);
    /// `[{rowId, call}]` of the open questions on the recent rows; `Err` when the read fails.
    fn open_questions(&self, key: &str) -> Result<Vec<Value>, String>;
    fn has_pending_ask(&self, key: &str) -> bool;
    fn asker_still_there(&self, pending_ask: bool, call: &Value) -> bool;

    // the turn's state (sister card server-chat)
    /// The live stream of the session, `{messageId}`.
    fn is_streaming(&self, key: &str) -> Option<Value>;
    /// `None` when there is no ledger.
    fn turn_ledger(&self, key: &str, ignore_boot: bool) -> Option<TurnLedger>;
    fn start_stream(&self, key: &str, message_id: &str, survives_restart: bool, broker_keeps: bool);
    fn end_stream(&self, key: &str, row_id: Option<&str>);
    fn stop_turn_body(&self, row_id: Option<&str>);

    // resends and holds
    fn idempotency_lookup(&self, slot: &str) -> Option<String>;
    fn idempotency_remember(&self, slot: &str, row_id: &str);
    fn new_uuid(&self) -> String;
    fn chat_turn_origin(&self, input: Value) -> Value;
    fn turn_gate_allowed(&self, origin: &Value, project_id: &str) -> bool;
    fn hold_until_resumed(&self, project_id: &str, hold_key: &str, session_key: &str, payload: String);
    fn quiet_skip(&self) -> bool;
    /// `savingHold.intercept`; `None` when there is no hold wired or it says nothing.
    fn saving_intercept(&self, key: &str, text: &str, body: &Value, author: Option<&Value>) -> Option<Value>;
    fn has_answer_relay(&self) -> bool;
    /// The carry is `{answers: [{content}], ..}`, opaque otherwise.
    fn relay_claim(&self, key: &str, tool_call_id: &str) -> Option<Value>;
    fn relay_take_owed(&self, key: &str) -> Option<Value>;
    fn relay_not_carried(&self, carry: &Value);
    fn relay_heard(&self, carry: &Value);
    fn register_recall(&self, key: &str, place: Value);

    // steer
    fn steer_state(&self, key: &str, id: &str) -> Option<Value>;
    /// The id of the offered item, when the running turn takes messages.
    fn offer_steer(&self, key: &str, text: &str, meta: Value) -> Option<String>;
    fn note_steer_message(&self, key: &str, id: &str, row_id: &str);
    fn note_steer_failed(&self, key: &str, id: &str);
    fn steered_mark(&self, meta: &Value) -> Value;
    fn attended_by_steer(&self, key: &str, meta: &Value);
    /// Resolves at the next turn end of this session.
    async fn turn_ended(&self, key: &str);

    // pure helpers owned by other cards
    fn resume_attempt_of(&self, body: &Value) -> i64;
    fn is_blank_for_api(&self, text: &str) -> bool;
    fn is_machine_body(&self, body: &Value) -> bool;
    fn is_person_sender(&self, body: &Value) -> bool;
    fn plan_mode_for(&self, turn_flag: bool, autonomy: Option<&str>) -> bool;
    fn is_side_question_topic(&self, topic_id: &str) -> bool;
    fn readable_answers(&self, text: &str) -> String;
    fn last_user_text(&self, messages: &Value) -> String;
    fn subagent_of(&self, key: &str) -> Option<SubagentOfChat>;

    // checkpoints
    fn checkpoints_enabled(&self) -> bool;
    async fn capture_checkpoint(&self, project_path: &str, key: &str, label: &str) -> Result<(), String>;

    // providers
    fn resolve_provider(&self, topic: Option<&Value>) -> Result<ProviderInfo, ResolveError>;
    fn provider_by_name(&self, name: &str) -> Result<ProviderInfo, String>;
    fn context_epoch(&self, provider: &str, key: &str) -> Option<i64>;
    fn register_stream_handler(&self, provider: &str, key: &str, run_id: Option<&str>);
    fn unregister_stream_handler(&self, provider: &str, key: &str);
    async fn complete(&self, provider: &str, messages: &Value, key: &str) -> Result<String, String>;
    /// `Err((is_abort, message))`; the port applies the 5 minute limit.
    async fn stream_http(&self, provider: &str, messages: &Value, key: &str) -> Result<HttpReply, (bool, String)>;
    /// Runs the gateway SSE consumer on the body of the last `stream_http`.
    fn consume_gateway(&self, key: &str, partial_id: &str);
    fn provider_survives_restart(&self, provider: &str) -> bool;
    fn turn_survives_restart(&self, provider_reattaches: bool, board_card: bool) -> bool;
    fn record_usage(&self, session_key: &str, topic_id: Option<&str>, model: &str, input: f64, output: f64);

    // context assembly and inline state
    fn provider_strategy(&self, provider: &str) -> Value;
    /// `{action, used}`.
    async fn enforce_context_ceiling(&self, key: &str, topic_id: Option<&str>, provider: &str) -> Value;
    fn delegation_nudge(&self, used: &Value) -> String;
    async fn recall_memory(&self, content: &str, working_dir: Option<&str>) -> Option<String>;
    fn push_snapshot(&self, envelope: &Value);
    fn inline_dedup_off(&self) -> bool;
    fn claude_session_id(&self, key: &str) -> Option<String>;
    fn compaction_count(&self, key: &str) -> i64;
    fn inline_scope(&self, claude_session_id: Option<&str>, compactions: i64, epoch: Option<i64>) -> String;
    /// `adaptEnvelope`: `dedup` is the inline scope when deduplicating; the port
    /// adds `alreadySent`, `pinnedContext` and the slash command check.
    fn adapt_envelope(&self, envelope: &Value, dedup: Option<&str>, slash_cwd: Option<&str>, cli_session_key: Option<&str>) -> Value;
    /// True when an undo is now held by the port (`rollbackInlineSent`).
    fn mark_inline_sent(&self, key: &str, scope: &str, payload: &Value) -> bool;
    fn rekey_inline_sent(&self, key: &str, from: &str, to: &str);
    fn is_passthrough_provider(&self, provider: &str) -> bool;
    /// The names' definitions: browser tools (when asked) then control tools.
    fn passthrough_tools(&self, with_browser: bool) -> Vec<Value>;
    fn has_browser_service(&self) -> bool;
    fn record_turn_tools(&self, topic_id: &Value, tools: &[Value]);
}

/// `turnLedger`: open, its state and its sources.
#[derive(Debug, Clone, Default)]
pub struct TurnLedger {
    pub open: bool,
    pub state: Value,
    pub sources: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct SubagentOfChat {
    pub id: String,
    pub runtime: String,
    pub adopted: bool,
}

/// The seam with the stream half of the turn (`chat-stream-setup`, `chat-timers`,
/// `chat-handler`, `chat-finalize`, `chat-failure`).
#[allow(async_fn_in_trait)]
pub trait StreamSeam {
    /// `closeTurnWithFailure`: closes the row and returns the sentence to show.
    fn close_turn_with_failure(&mut self, error: &str, row_id: &str) -> String;
    fn undo_inline_mark(&mut self);
    fn is_finalized(&self) -> bool;
    fn set_finalized(&mut self);
    async fn write_sse(&mut self, data: &str);
    /// `writeTurnEnd({ end: "error" })`.
    async fn write_turn_end_error(&mut self);
    async fn close_client(&mut self);
}
