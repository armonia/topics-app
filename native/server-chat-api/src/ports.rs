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

// --- topics (`topics.ts`, `topics-update.ts`, `topics-projects.ts`, `topics-ui-state.ts`) ---

/// A project of the project store.
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(default)]
pub struct ProjectRow {
    pub id: String,
    pub name: String,
    pub slug: String,
    pub path: String,
    pub archived: bool,
}

/// What a creator of the worktree standard wrote on its folder.
#[derive(Debug, Clone)]
pub struct OwnerMarker {
    pub creator: String,
    /// The session's transcript, or else its id.
    pub session_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct NewWorktree {
    pub project_id: String,
    pub name: String,
    pub branch: Option<String>,
    pub abs_path: String,
    pub source: String,
    /// `Some` only for a marked creator: the key Bun writes, null included.
    pub session_ref: Option<Option<String>>,
}

pub struct ArchiveOutcome {
    pub topic: serde_json::Value,
    pub purge_error: Option<String>,
}

/// One rewritten ui_state record.
pub struct UiStateRow {
    pub key: String,
    pub value: String,
    pub server_seq: i64,
}

#[derive(Debug, Clone, Default)]
pub struct TranscriptFacts {
    pub cwd: Option<String>,
    pub branch: Option<String>,
    pub permission_mode: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct AdoptedCheckout {
    pub project_dir: String,
    pub worktree_dir: Option<String>,
    pub worktree_name: Option<String>,
}

/// The row of `claude_code_sessions` an adoption writes.
#[derive(Debug, Clone, serde::Serialize)]
pub struct AdoptedSession {
    pub session_key: String,
    pub claude_session_id: String,
    pub now: String,
    pub jsonl_path: String,
    pub import_offset: i64,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct TopicChangeInputs {
    pub cwd: Option<String>,
    pub messages: Vec<serde_json::Value>,
    /// `{task, worktree, repoPath}` on the topic of a board card.
    pub anchors: Option<serde_json::Value>,
}

/// What a changeset is computed on, opaque to the routes.
#[derive(Debug, Clone)]
pub struct DiffTarget(pub serde_json::Value);

/// What the topics routes need. Topics travel as the objects of the API
/// (camelCase). Every write is here: no table of these has Rust as its writer.
pub trait TopicsPorts: Send + Sync {
    // Clock, ids, process.
    fn now_ms(&self) -> i64;
    fn new_uuid(&self) -> String;
    fn home_dir(&self) -> std::path::PathBuf;
    fn app_data_dir(&self) -> std::path::PathBuf;
    fn server_cwd(&self) -> String;
    /// `path.resolve`.
    fn resolve_path(&self, path: &str) -> std::path::PathBuf;
    fn broadcast(&self, frame: serde_json::Value);

    // Topics (`server/utils.ts`).
    fn topic_by_id(&self, id: &str) -> Option<serde_json::Value>;
    fn topic_by_session_key(&self, session_key: &str) -> Option<serde_json::Value>;
    /// `loadTopics({ archived, listShape: true }).topics`.
    fn load_topics(&self, archived: bool) -> serde_json::Value;
    fn count_topics(&self) -> i64;
    fn topic_ids_in_project(&self, project_path: &str) -> Vec<String>;
    fn slugify(&self, name: &str) -> String;
    fn save_topic(&self, topic: &serde_json::Value);
    /// In one transaction.
    fn save_topics(&self, topics: &[serde_json::Value]);
    /// A new topic and, in the same transaction, its limit of tools.
    fn create_topic(&self, topic: &serde_json::Value, tools: Option<&[String]>);
    /// The topic, its CLI session and the imported history, all or nothing.
    fn create_adopted_topic(&self, topic: &serde_json::Value, session: &AdoptedSession, messages: &[serde_json::Value]) -> Result<(), String>;
    /// Upsert of `claude_code_sessions`.
    fn bind_claude_session(&self, session: &AdoptedSession);
    /// In one transaction; `unread` topics are marked read at `now`.
    fn save_topics_and_unread(&self, topics: &[serde_json::Value], unread: &[String], now: &str);
    /// `sort_order` and `updated_at` only, in one transaction.
    fn reorder_topics(&self, order: &[serde_json::Value], now: &str);
    /// The frame-ready purge and reopen services (`services/archive-topic.ts`),
    /// wired with `topics::ui_state`.
    fn archive_topic_fully(&self, id: &str) -> ArchiveOutcome;
    fn reopen_topic_fully(&self, id: &str) -> Option<serde_json::Value>;
    /// Runs `rewrite` on every ui_state record in one immediate transaction,
    /// stores the changed ones with fresh `server_seq`, and returns them.
    fn rewrite_ui_state(&self, rewrite: &mut dyn FnMut(&str) -> Option<String>) -> Result<Vec<UiStateRow>, String>;
    fn purge_topic_browser_state(&self, topic_id: &str);
    fn load_unread(&self) -> serde_json::Value;
    fn update_unread_count(&self, topic_id: &str);

    // Messages.
    fn local_messages(&self, session_key: &str) -> Vec<serde_json::Value>;
    fn append_local_message(&self, session_key: &str, role: &str, content: &str) -> serde_json::Value;
    /// The window of a thread, hydrated and lean for the wire, and its total.
    /// `None` stands for `NaN`.
    fn thread_messages(&self, session_key: &str, limit: Option<i64>, offset: Option<i64>) -> (Vec<serde_json::Value>, i64);
    fn message_session_key(&self, message_id: &str) -> Option<String>;
    fn message_by_id(&self, message_id: &str) -> Option<serde_json::Value>;
    fn lean_message(&self, message: serde_json::Value) -> serde_json::Value;
    fn search_transcripts(&self, query: &serde_json::Value, limit: &serde_json::Value) -> Vec<serde_json::Value>;
    fn readable_answers(&self, content: &str) -> String;
    fn topic_previews(&self, archived: bool) -> serde_json::Value;

    // Live state of the turns.
    fn active_stream_keys(&self) -> Vec<String>;
    fn pending_input_since(&self, topic: &serde_json::Value) -> Option<i64>;
    fn human_hold_age_ms(&self, session_key: &str) -> Option<i64>;
    /// `tool_calls` and `blocks` of the latest row, decoded.
    fn latest_row_body(&self, db: &rusqlite::Connection, session_key: &str) -> Option<(Option<String>, Option<String>)>;
    fn waiting_ask_started_at(&self, tool_calls: Option<String>, blocks: Option<String>, now: i64) -> Option<i64>;
    fn with_background_work(&self, sessions: Vec<serde_json::Value>) -> Vec<serde_json::Value>;
    fn command_services(&self) -> serde_json::Value;
    fn is_side_question_topic(&self, id: &str) -> bool;

    // Providers and session settings.
    fn provider_name(&self, topic: &serde_json::Value) -> Result<String, String>;
    /// `declaredProviderName`; with `with_default` the configured default fills in.
    fn declared_provider_name(&self, name: Option<&str>, with_default: bool) -> Option<String>;
    /// Project override then global default over `{provider, model, effort, fast}`.
    fn apply_session_defaults(&self, asked: serde_json::Value, project_path: Option<&str>) -> serde_json::Value;
    /// `Ok(None)`: no limit; `Err`: not a list of names.
    fn requested_chat_tools(&self, tools: Option<&serde_json::Value>) -> Result<Option<Vec<String>>, ()>;
    fn send_initial_message(&self, session_key: &str, content: &str);
    /// The idle respawn, the notice owed to the chat and the context ring, all
    /// best effort after a change of effort, model, provider or autonomy.
    fn respawn_after_config_change(&self, topic: &serde_json::Value, autonomy_before: &serde_json::Value, model_before: &serde_json::Value, effort_changed: bool);

    // Who is asking and the coordinator.
    fn is_interface_request(&self, req: &crate::topics::Request) -> bool;
    fn is_verified_person(&self, req: &crate::topics::Request) -> bool;
    fn person_only_body(&self, what: &str) -> serde_json::Value;
    fn client_project_path_refused(&self, req: &crate::topics::Request, path: &str) -> bool;
    fn client_project_path_error(&self) -> &str;
    fn is_global_orchestrator_topic(&self, topic_id: &str) -> bool;
    fn is_global_orchestrator_session(&self, session_key: &str) -> bool;
    fn is_eligible_orchestrator_session(&self, session_key: &str) -> bool;
    fn present_orchestrator_topic(&self, topic: serde_json::Value) -> serde_json::Value;

    // Projects and worktrees.
    fn canonical_project_path(&self, path: &str) -> String;
    fn projects(&self) -> Vec<ProjectRow>;
    fn project_by_path(&self, path: &str) -> Option<ProjectRow>;
    fn canonical_project_of(&self, dir: &str) -> Option<ProjectRow>;
    /// `matchProjectRefAll` over `(path, name, slug)`.
    fn match_project_ref_all(&self, reference: &str, candidates: &[(String, Option<String>, Option<String>)]) -> Vec<String>;
    fn project_id_for_path(&self, path: &str) -> String;
    fn detect_project_path(&self, messages: &[serde_json::Value]) -> Option<String>;
    fn worktree(&self, id: &str) -> Option<serde_json::Value>;
    fn worktree_by_abs_path(&self, abs_path: &str) -> Option<serde_json::Value>;
    fn worktree_names(&self, project_id: &str) -> Vec<String>;
    fn create_worktree(&self, row: NewWorktree) -> String;
    fn set_worktree_ready(&self, id: &str);
    fn owner_marker(&self, abs_path: &str) -> Option<OwnerMarker>;
    fn is_inside_worktree_root(&self, abs_path: &str) -> bool;
    fn worktree_roots_for(&self, topic_paths: &[String], known: &[String]) -> serde_json::Value;
    fn restore_archived_worktree(&self, id: &str) -> Result<(), String>;
    /// `listForProjectGesture` with `gesture`, else `listIfOnlyProjectChat`.
    /// Marks the topic and says whether it changed.
    fn list_topic_in_project(&self, topic: &mut serde_json::Value, gesture: bool) -> bool;
    fn move_topic_pane_to_project(&self, topic_id: &str, browser_context: &str, project: &str);
    fn move_terminal_pane_to_project(&self, terminal: &serde_json::Value, project: &str) -> (String, String);
    fn terminal_session(&self, id: &str) -> Option<serde_json::Value>;

    // Closing a chat.
    fn drop_turn_checkpoints(&self, project: &str, session_key: &str);
    fn stop_topic_processes(&self, topic_id: &str);
    fn park_topic_session(&self, session_key: &str);
    fn record_retirement(&self, topic_id: &str, at: &str, why: &str);
    fn clear_retirement(&self, topic_id: &str);
    fn set_topic_closed(&self, topic_id: &str, closed: bool);

    // Adoption.
    fn parse_transcript_facts(&self, text: &str) -> TranscriptFacts;
    fn parse_transcript_messages(&self, text: &str) -> Vec<serde_json::Value>;
    fn resolve_adopted_checkout(&self, cwd: &str) -> AdoptedCheckout;
    fn autonomy_for_permission_mode(&self, mode: Option<&str>) -> Option<String>;
    fn resumable_claude_sessions(&self, project: &str, owned: &std::collections::HashSet<String>, before: Option<&str>) -> serde_json::Value;

    // Slash commands, changes, preview.
    fn is_valid_slash_command_name(&self, name: &str) -> bool;
    fn slash_command_source(&self, name: &str, cwd: &str) -> Option<serde_json::Value>;
    fn slash_menu_entries(&self, provider: Option<&str>, session_key: Option<&str>, project_path: Option<&str>, cwd: &str) -> serde_json::Value;
    fn task_for_topic(&self, topic_id: &str) -> Option<serde_json::Value>;
    fn topic_changes(&self, inputs: &TopicChangeInputs) -> serde_json::Value;
    fn resolve_change_target(&self, inputs: &TopicChangeInputs) -> Option<DiffTarget>;
    fn diff_stat(&self, target: &DiffTarget) -> Vec<serde_json::Value>;
    fn diff_file_patch(&self, target: &DiffTarget, file: &str, full_context: bool, original: Option<&str>) -> Option<serde_json::Value>;
    /// The patch bundle and its revisions.
    fn diff_bundle(&self, target: &DiffTarget) -> (serde_json::Value, serde_json::Value);
    fn serve_diff_blob(&self, target: &DiffTarget, file: &str, blob: &str) -> (u16, Vec<(String, String)>, Vec<u8>);
    fn can_start_chat_preview(&self) -> bool;
    fn start_chat_preview(&self, topic_id: &str);

use serde_json::Value;

/// What the streaming half of a chat turn (`stream`) needs: the turn state of
/// the sister card, the message writers, the providers, usage, attention.
///
/// Data crosses as `serde_json::Value` in the shape the app already sends
/// (camelCase); a key Bun leaves `undefined` is absent. Methods are
/// synchronous: what Bun does behind a promise (tool dispatch, turn-end hook)
/// comes back as a later call on the engine.
///
/// The wiring also has to do what stays outside the engine: put
/// `guardFinalizedTurn` / `onFirstModelEvent` in front of the event methods,
/// keep the SSE ping, and write through `writeWhenFree`.
pub trait StreamPorts: Send + Sync {
    fn now_ms(&self) -> i64;
    fn server_cwd(&self) -> String;

    // Frames and the SSE of the sender.
    fn broadcast_all(&self, frame: Value);
    fn broadcast_topic(&self, topic_id: &str, frame: Value);
    fn sse(&self, data: &str);
    fn stop_ping(&self);
    fn close_client(&self);

    // Registry of the live streams (sister card).
    fn is_streaming(&self, session_key: &str) -> bool;
    fn start_stream(&self, session_key: &str, message_id: &str, survives_restart: bool, broker_keeps: bool);
    /// The tool calls the close cancelled.
    fn end_stream(&self, session_key: &str, row_id: &str, keep_awaiting: &[String]) -> Vec<Value>;
    fn update_stream_content(&self, session_key: &str, content: &str, thinking: &str);
    fn update_stream_activity(&self, session_key: &str);
    fn set_stream_slow(&self, session_key: &str, slow: bool);
    fn set_stream_retry(&self, session_key: &str, retry: Option<Value>);
    fn set_stream_unattended(&self, session_key: &str);
    fn stream_unattended(&self, session_key: &str) -> bool;
    fn keep_stream_panel(&self, session_key: &str, tool_call_id: &str);
    /// True when the id was a kept panel; it is forgotten.
    fn take_stream_panel(&self, session_key: &str, tool_call_id: &str) -> bool;
    fn remember_live_tool_tail(&self, session_key: &str, tool_call_id: &str, partial: &str);
    fn forget_live_tool_tail(&self, session_key: &str, tool_call_id: &str);

    // Message rows.
    fn close_kept_partials(&self, session_key: &str);
    /// `kind`: "new", "woken" or "reattach". `{id, parentId?, timestamp, reusedBody?}`,
    /// with `timestamp` in epoch milliseconds (Bun stores the ISO text).
    fn open_partial_row(&self, session_key: &str, kind: &str) -> Value;
    /// `{content, thinking, toolCallsJson, blocksJson}`, decoded and whole.
    fn read_row_body(&self, row_id: &str) -> Option<Value>;
    fn last_message_id(&self, session_key: &str) -> Option<String>;
    /// `clearsPartial` in the patch: `partial` and `streamedAt` are cleared.
    fn update_message(&self, session_key: &str, patch: Value, row_id: Option<&str>) -> Option<Value>;
    fn close_row_as_error(&self, row_id: &str);
    fn set_row_tool_calls(&self, row_id: &str, tool_calls_json: Value);
    fn add_tool_call(&self, session_key: &str, tool_call: Value, row_id: &str);
    fn update_tool_result(&self, session_key: &str, tool_call_id: &str, result: &str, error: Option<&str>, ended_at: i64, row_id: &str);
    fn update_tool_fields(&self, session_key: &str, tool_call_id: &str, patch: Value, row_id: &str);
    fn discard_if_empty_turn(&self, session_key: &str, message: Option<Value>) -> Option<String>;
    fn append_assistant_message(&self, session_key: &str, content: &str) -> Value;
    fn persist_body(&self, body: TurnBody<'_>, with_text: bool, blocks_bytes: usize, force: bool);
    /// Drops the deferred write.
    fn dispose_body(&self);
    fn register_body_flush(&self, session_key: &str);
    fn release_body_flush(&self, session_key: &str);
    fn stop_turn_body(&self, row_id: &str);
    /// Is a late answer being written on this turn's row (`late-answer-lane`)?
    fn late_answer_open(&self) -> bool;
    fn open_compaction(&self, session_key: &str) -> bool;
    fn insert_compaction(&self, session_key: &str, topic_id: Option<&str>, after_message_id: Option<&str>, marker: Value) -> Option<Value>;
    fn backfill_post_tokens(&self, session_key: &str, tokens: f64) -> Option<Value>;
    fn record_session_context(&self, row: Value);

    // Topic and its side effects.
    fn finalize_turn_activity(&self, topic: &Value, visible: Option<bool>);
    fn save_topic(&self, topic: &Value);
    fn update_unread(&self, topic_id: &str);
    fn watch_subagents(&self, topic_id: &str, session_key: &str);
    fn detect_localhost(&self, scan_window: &str, topic: Option<&Value>);
    fn auto_bind_project(&self, topic: &Value);
    fn resolve_topic_cwd(&self, topic: &Value) -> Option<String>;
    fn board_owns_session(&self, session_key: &str) -> bool;
    fn attach_media(&self, request: Value);
    fn get_active_goal(&self, topic_id: &str) -> Option<Value>;
    fn replace_goal_steps(&self, goal_id: &str, steps: Value);
    fn session_has_open_question(&self, session_key: &str) -> bool;
    fn chat_is_open(&self, topic_id: Option<&str>) -> bool;

    // Attention, activity log, processes.
    fn start_turn_attention(&self, topic: Option<&Value>, board_agent: bool);
    fn end_turn_attention(&self, topic: &Value, frame: Value, extra: Value);
    fn background_for_attention(&self, session_key: &str, own_wake: Option<&str>) -> Option<Value>;
    fn plan_approval_opened(&self, session_key: &str, tool_call_id: &str, text: &str);
    /// `kind`: complete, aborted, error, recovered, soft_timeout, hard_timeout.
    fn log_stream(&self, kind: &str, entry: Value);
    fn classify_shell(&self, detail: Option<&Value>, result: &str, is_error: bool) -> Option<Value>;
    fn register_shell(&self, shell: Value);
    fn note_shell_output(&self, session_key: &str, shell_id: &str, output: Value);
    fn close_shell(&self, session_key: &str, shell_id: &str);
    fn session_cli_pid(&self, session_key: &str) -> Option<i64>;

    // Provider of this turn and the provider registry.
    fn provider_has_capability(&self, capability: &str) -> bool;
    fn provider_process_alive(&self) -> bool;
    fn provider_resync(&self, session_key: &str);
    fn provider_unregister_handler(&self, session_key: &str);
    fn provider_abort(&self, session_key: &str, reason: &str);
    fn provider_survives_restart(&self) -> bool;
    fn turn_survives_restart(&self, provider_reattaches: bool, board_card: bool) -> bool;
    fn runs_browser_tools_itself(&self, provider: &str) -> bool;
    fn is_passthrough_provider(&self, provider: &str) -> bool;
    fn is_control_tool(&self, name: &str) -> bool;
    /// The end comes back as `ChatStream::on_browser_tool_done`.
    fn dispatch_browser_tool(&self, tool_call_id: &str, name: &str, args: &Value, topic: &Value);
    /// The end comes back as `ChatStream::on_control_tool_done`.
    fn dispatch_control_tool(&self, tool_call_id: &str, name: &str, args: &Value, topic: &Value);
    fn browser_context_id(&self, topic: &Value) -> String;
    fn mark_browser_navigated(&self, topic_id: &str);
    fn clear_runtime_hold(&self, provider: &str);
    fn parse_codex_usage_limit(&self, error: &str) -> Option<Value>;
    fn parse_claude_usage_limit(&self, error: &str) -> Option<Value>;
    fn set_provider_hold(&self, hold: Value);
    fn remember_codex_hold_login(&self);
    fn hold_label(&self, until_ms: &Value) -> String;
    fn provider_hold_key(&self, provider: &str) -> String;
    fn is_billing_failed(&self, error: &str) -> bool;
    fn hold_for_billing_failure(&self, provider: &str) -> Value;
    /// `(next provider, the topic pinned to it)`.
    fn apply_usage_fallback(&self, error: &str, current: &str, topic: &Value) -> Option<(String, Value)>;
    fn fallback_notice(&self, from: &str, to: &str) -> String;
    fn trailing_fallback_notice(&self, error: &str) -> Option<String>;
    fn nudge_resume_soon(&self);

    // Ends, notices and texts (shared and lib modules of other entries).
    fn cancelled(&self, cause: &str, detail: Option<&str>) -> Value;
    fn record_turn_start(&self, session_key: &str, turn_id: &str, by_person: bool, key: &Value);
    fn record_turn_end(&self, session_key: &str, info: Value);
    /// `{info, atMs}`.
    fn read_turn_end(&self, session_key: &str) -> Option<Value>;
    fn classify_turn_error(&self, message: &str) -> Value;
    fn is_machine_stop(&self, cause: Option<&str>) -> bool;
    fn is_acp_stop_reason(&self, end: &str) -> bool;
    fn append_interrupted_verdict(&self, blocks: &[Value], text: &str, cause: &str) -> Value;
    fn cancelled_notice(&self, info: &Value, has_produced: bool, resumes_by_itself: bool) -> Option<String>;
    fn outage_cut_picked_up(&self, session_key: &str, row_id: &str, topic_id: Option<&str>) -> bool;
    fn outage_cut_not_resent(&self, cause: Option<&str>, blocks: &[Value], direct_answer: &dyn Fn() -> bool) -> bool;
    fn resumes_by_itself(&self, cause: Option<&str>, blocks: &[Value], direct_answer: &dyn Fn() -> bool) -> bool;
    fn abort_log_title(&self, info: &Value) -> String;
    fn readable_error(&self, error: &str) -> String;
    fn row_carries_work(&self, row: &Value) -> bool;
    fn send_failure_notice(&self, row: Option<&Value>, error: &str) -> Option<String>;
    fn short_error_detail(&self, error: &str) -> String;
    fn find_plan_awaiting_approval(&self, blocks: &[Value]) -> Option<Value>;
    fn permission_mode(&self, autonomy: Option<&str>) -> Value;
    fn should_ask_plan_approval(&self, reason: &str, permission_mode: &Value, plan: Option<&Value>) -> bool;
    fn plan_approval_schema(&self) -> Value;
    /// `{status, error?}`.
    fn tool_outcome_at_turn_end(&self, reason: &str, turn_end: Option<&Value>, error: Option<&str>) -> Value;
    fn merge_reattached_row(&self, snapshot: &Value, current: Value) -> Value;
    fn replayed_view(&self, snapshot: Option<&Value>, blocks: &[Value]) -> Value;
    fn derive_tool_detail(&self, name: &str, args: Option<&Value>, result: Option<&str>, failed: Option<bool>) -> Value;
    fn failed_tool_text(&self, result: &str, name: Option<&str>) -> String;
    fn tools_suspend_soft_timer(&self, announced: usize, executing: usize, signals_exec_start: bool) -> bool;
    fn is_awaiting_human(&self, status: Option<&str>) -> bool;
    fn woken_banner(&self, source: &Value) -> Vec<Value>;
    fn command_wake_banner(&self, process_exit: &Value) -> Vec<Value>;
    /// `{startedAt?, endedAt?}` per tool call id, of the adopted row.
    fn tool_times_of_row(&self, blocks_json: &Value, tool_calls_json: &Value) -> Value;
    fn first_times(&self, on_timeline: Option<&Value>, adopted: Option<&Value>) -> Value;
    fn is_automatic_wake(&self, body: &Value) -> bool;
    fn is_nudge(&self, body: &Value) -> bool;
    fn answers_wake_row(&self, session_key: &str, resend_of: Option<&str>) -> bool;
    /// Text the composed turn gets back from the provider's final message (`chat.ts`).
    fn extract_final_text(&self, message: &Value) -> Option<String>;
    fn native_result_text(&self, provider: &str, message: &Value) -> Option<String>;
    fn missing_final_text(&self, content: &str, blocks: &[Value], final_text: Option<&str>) -> String;
    /// The usage fields of `chat.ts` `captureProviderUsage`: `{usagePromptTokens?, ...}`.
    fn capture_provider_usage(&self, message: &Value) -> Value;
    /// Drops the optimistic "preamble already sent" mark.
    fn undo_inline_mark(&self);

    // Human wait ledger.
    fn human_wait_open(&self, tool_call_id: &str, at: i64);
    fn human_wait_close(&self, tool_call_id: &str, at: i64);
    fn human_wait_close_all(&self, at: i64);
    fn human_wait_total_ms(&self) -> i64;

    // Usage and prices.
    fn empty_turn_usage(&self) -> Value;
    fn accumulate_turn_usage(&self, live: &Value, call: &Value) -> Value;
    fn turn_usage_wire(&self, live: &Value) -> Value;
    /// `None` when the model is unknown (Bun throws).
    fn calls_cost_usd(&self, calls: &[Value], model: &str) -> Option<f64>;
    fn build_context_update(&self, tokens: f64, model: Option<&str>, fallback: Option<&str>, window: Option<f64>) -> Value;

    // After the turn.
    fn background_of_turn(&self, session_key: &str, own_wake: Option<&str>) -> Value;
    fn on_chat_turn_end(&self, topic_id: &str, clean: bool);
    fn hook_chain(&self, session_key: &str) -> Value;
    /// The goal loop's end of turn; its outcome comes back with the hook verdict.
    fn goal_on_turn_end(&self, turn: Value);
    /// The verdict comes back as `ChatStream::on_hook_verdict`.
    fn run_turn_end_hook(&self, event: Value);
    fn continue_after_turn_end_hook(&self, request: Value);
    fn checkpoints_enabled(&self) -> bool;
    fn capture_turn_checkpoint(&self, project_path: &str, session_key: &str, label: &str);
}

/// The body of the turn as it stands, for whoever writes it to its row.
pub struct TurnBody<'a> {
    pub session_key: &'a str,
    pub row_id: &'a str,
    pub blocks: &'a [Value],
    pub content: &'a str,
    pub thinking: &'a str,
    pub tracked_tools: usize,
    pub reattach_snapshot: Option<&'a Value>,
}
