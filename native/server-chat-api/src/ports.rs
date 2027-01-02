//! What this crate needs from the other cards, one trait per area. The wiring
//! is not ours: the tests use fakes.

// ---- intake: POST /api/chat up to the provider call, steer, fallback -------

use topics_server_shared::server::mention_facts::MentionWriter;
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
    /// A turn the machine owes may still start in this chat: an open one, or an
    /// archived one the port knows is still written in.
    fn chat_takes_turns(&self, topic: &Value, _session_key: &str) -> bool {
        matches!(topic["archived"], Value::Null | Value::Bool(false))
    }

    // the request
    fn is_internal(&self) -> bool;
    fn agent_auth_ok(&self) -> bool;
    /// The session whose token the request carries (`provenSessionKey`).
    fn proven_session_key(&self) -> Option<String> {
        None
    }
    /// `senderOfRequest`: `{route, cards}` as `server-shared` works them out, read
    /// while the sender's turn is still running. `channel` is the trusted sender of
    /// a channel turn who is not the owner. No `route`: a person wrote it.
    fn sender_of_request(&self, _to_session: &str, _declared: Option<&Value>, _sent_by_agent: bool, _channel: Option<&Value>) -> Value {
        serde_json::json!({})
    }
    fn request_identity(&self) -> Value;
    /// The text with what its `@` mentions refer to, for this writer in this chat.
    fn told_with_mentions(&self, text: &str, _writer: &MentionWriter, _topic: Option<&Value>) -> String {
        topics_server_shared::shared::mention::with_mention_note(text)
    }
    /// Whoever writes is a guest of a shared chat: their device.
    fn guest_device(&self) -> Option<String> {
        None
    }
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
    /// `isDeletedChat`: the chat of this session was deleted for good.
    fn chat_deleted(&self, _session_key: &str) -> bool {
        false
    }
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
    fn hold_until_resumed(&self, project_id: &str, hold_key: &str, session_key: &str, payload: String, sender: &Value) -> Result<(), String>;
    /// The machine ceiling on turns (`turn-ceiling.ts`): may a turn nobody typed
    /// start now? Takes the place when it may.
    fn machine_has_room(&self, _session_key: &str) -> bool {
        true
    }
    /// Parks the message until its turn comes (`holdAtCeiling`); false when it
    /// may start now.
    /// `Err`: it could not be written.
    fn hold_at_ceiling(&self, _session_key: &str, _key: &str, _payload: String, _sender: &Value) -> Result<bool, String> {
        Ok(false)
    }
    /// The turn the ceiling let through is opening.
    fn gated_turn_opens(&self, _session_key: &str) {}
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
    fn takes_steer(&self, key: &str) -> bool;
    /// The id of the offered item, when the running turn takes messages.
    fn offer_steer(&self, key: &str, text: &str, meta: Value) -> Option<String>;
    fn note_steer_message(&self, key: &str, id: &str, row_id: &str);
    fn note_steer_failed(&self, key: &str, id: &str);
    /// A message waits for a turn: `GET /api/chat/steer` answers `pending`.
    fn waiting_in_line(&self, _key: &str, _id: &str) {}
    /// Its row was written and a turn carries it.
    fn waiting_taken(&self, _key: &str, _id: &str, _row_id: &str) {}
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
    /// The permission policy in force for this chat (`lib/permission-policy.ts`);
    /// `None` on a database without policies, where the stored level decides.
    fn effective_policy(&self, _topic: &serde_json::Value) -> Option<&'static str> {
        None
    }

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

/// The answer of `TopicsPorts::written_topics`.
#[derive(Debug, Default)]
pub struct WrittenTopics {
    /// `{id: topic}` as `JSON.stringify` writes it.
    pub json: Vec<u8>,
    /// The project folder of every chat read, side questions included.
    pub project_paths: Vec<String>,
}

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
    /// The same list already written, without the side questions. `None`: the
    /// route builds it from `load_topics`.
    fn written_topics(&self, _archived: bool) -> Option<WrittenTopics> {
        None
    }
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
    fn rewrite_ui_state(&self, rewrite: &mut dyn FnMut(&str, &str) -> Option<String>) -> Result<Vec<UiStateRow>, String>;
    /// Every ui_state record, as `(key, value)`.
    fn ui_state_rows(&self) -> Result<Vec<(String, String)>, String>;
    /// Upserts one record with a fresh `server_seq`, which it returns.
    fn ui_state_put(&self, key: &str, value: &str) -> Result<i64, String>;
    fn ui_state_delete(&self, key: &str) -> Result<(), String>;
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
    /// The permission policy in force for this chat (`lib/permission-policy.ts`);
    /// `None` on a database without policies, where the stored level decides.
    fn effective_policy(&self, _topic: &serde_json::Value) -> Option<&'static str> {
        None
    }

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
    /// The registered projects, archived ones left out: the folder, and whether
    /// it stands by itself (`standsAlone` of `project-family.ts`).
    fn registered_projects(&self) -> Vec<(String, bool)>;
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
}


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
    /// `messageQuotaField` of the figures of a frame; `None` when it cannot be told.
    fn quota_pct(&self, figures: &Value, provider: Option<&str>) -> Option<f64>;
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
    /// Has the turn of this row ended already, whoever followed it.
    fn row_closed(&self, _row_id: &str) -> bool {
        false
    }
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
    fn open_compaction(&self, session_key: &str) -> bool;
    fn insert_compaction(&self, session_key: &str, topic_id: Option<&str>, after_message_id: Option<&str>, marker: Value) -> Option<Value>;
    fn backfill_post_tokens(&self, session_key: &str, tokens: f64) -> Option<Value>;
    fn record_session_context(&self, row: Value);
    /// The prompt size of the latest call of the Topics engine (`recordPromptSize`).
    fn record_prompt_size(&self, _topic_id: &str, _tokens: f64) {}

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
    /// A provider that cannot tell counts as not alive.
    fn provider_process_alive(&self, session_key: &str) -> bool;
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
    /// The permission policy in force for this chat (`lib/permission-policy.ts`);
    /// `None` on a database without policies, where the stored level decides.
    fn effective_policy(&self, _topic: &serde_json::Value) -> Option<&'static str> {
        None
    }

    fn should_ask_plan_approval(&self, reason: &str, permission_mode: &Value, plan: Option<&Value>) -> bool;
    fn plan_approval_schema(&self) -> Value;
    /// `{status, error?}`.
    fn tool_outcome_at_turn_end(&self, reason: &str, turn_end: Option<&Value>, error: Option<&str>) -> Value;
    fn merge_reattached_row(&self, snapshot: &Value, current: Value) -> Value;
    fn replayed_view(&self, snapshot: Option<&Value>, blocks: &[Value]) -> Value;
    /// From here on a window that connects is shown the replay of this turn.
    fn open_replay(&self, _session_key: &str, _row_id: &str, _snapshot: &Value, _blocks: &[Value]) {}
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
    /// `reconcileDeclaredWait` with `{topicId, report, byPerson, startedAtMs}`.
    /// True when the agent has to be asked to pin its question.
    fn reconcile_declared_wait(&self, session_key: &str, request: Value) -> bool;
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

/// The permission policy in force for a chat.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionPolicy {
    /// «Approva per me»: the reviewer answers in the person's place.
    pub reviewing: bool,
    pub free: bool,
}

/// The reviewer's answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reviewed {
    Allow,
    Deny(String),
    /// The person decides, told this.
    Flag(String),
}

/// What a person's one-time yes does for a command a fixed rule refused (AGENT-PERMIT-01).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandPermit {
    /// It was there, and is spent: the command runs now.
    Taken,
    /// Refused, with what the refusal adds for the model.
    Refused(&'static str),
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
    /// `sessionPolicy`: how this chat asks. `None` when nothing is stored: then
    /// its autonomy level alone decides, through `session_is_free`.
    fn permission_policy(&self, session_key: &str) -> Option<SessionPolicy>;
    /// `fixedRefusal`: why a fixed rule refuses this request, asked before any consent.
    fn fixed_refusal(&self, session_key: &str, tool_name: &str, input: &serde_json::Value, free: bool, reviewed: bool) -> Option<String>;
    /// Spends the person's yes on this command, when it is the one thing that stops it.
    fn command_permit(&self, session_key: &str, tool_use_id: &str, tool_name: &str, input: &serde_json::Value) -> impl std::future::Future<Output = CommandPermit> + Send;
    /// `reviewPermission`, on the model of the reviewer.
    fn review_permission(&self, session_key: &str, tool_name: &str, input: &serde_json::Value) -> impl std::future::Future<Output = Reviewed> + Send;
    /// `readDispatchBinding(…).dispatched`.
    fn is_card_session(&self, session_key: &str) -> bool;
    /// «Consenti sempre in questo progetto»: the project of this chat.
    fn add_project_tool_grant(&self, session_key: &str, pattern: &str) -> bool;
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
    fn grant_allows(&self, session_key: &str, tool_name: &str) -> bool;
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
pub struct ResumeProvider {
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
    /// `ctx.chatJobs.look`: what each scheduled job is now. `None`: there is no jobs service.
    fn askable_jobs(&self, ids: &[String], asked_at: Option<f64>) -> Option<Result<Vec<serde_json::Value>, String>>;
    /// `ctx.chatJobs.switchOn`, in the name of who asks.
    fn switch_jobs_on(&self, ids: &[String], asked_at: Option<f64>, request: &RequestInfo) -> Result<Vec<serde_json::Value>, String>;
    /// The person approved this command for this chat, once (AGENT-PERMIT-01). `lands` is
    /// where the panel that answers says each `ssh` lands. False when it is an `ssh` and
    /// that is not what was read for the panel of this call.
    fn grant_command(&self, session_key: &str, tool_call_id: &str, approved: &topics_server_shared::server::command_permit::ApprovedCommand, lands: &serde_json::Value) -> bool;
    /// `isPersonForOwnSetting`: must be false when in doubt.
    fn is_person_for_own_setting(&self, request: &RequestInfo) -> bool;
    /// The person's own signature over this very request, with nothing standing in
    /// for it. Good for one reading. Must be false when in doubt.
    fn is_signed_by_person(&self, request: &RequestInfo) -> bool;
    /// Some device holds a key that `is_signed_by_person` would take.
    fn person_can_sign(&self) -> bool;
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
    /// The questions of the call have their answer, and no leg comes back to say so on the session's card.
    fn answered_without_asker(&self, session_key: &str, call: &serde_json::Value);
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
    fn provider_of(&self, topic: Option<&serde_json::Value>) -> ResumeProvider;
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

// ---------------------------------------------------------------- sessions ---
//
// History, fork, edit, move, coordinator, session control, abort and commands.
// Topics and messages travel as `serde_json::Value` in the wire shape
// (camelCase). The methods may block: the handlers are synchronous and the
// wiring runs them off the async threads.

use crate::policy::BrokerTurnState;
use axum::http::HeaderMap;
use std::path::PathBuf;

/// What every area of the session routes reads and announces.
pub trait SessionStore {
    fn topic_by_id(&self, id: &str) -> Option<Value>;
    fn topic_by_session_key(&self, session_key: &str) -> Option<Value>;
    /// `saveSingleTopic`.
    fn save_topic(&self, topic: &Value);
    /// `broadcastToAll`.
    fn broadcast(&self, frame: Value);
    fn is_global_orchestrator_session(&self, session_key: &str) -> bool;
    fn is_eligible_global_orchestrator_session(&self, session_key: &str) -> bool;
    fn is_global_orchestrator_topic(&self, topic_id: &str) -> bool;
}

/// Which columns of a message a read asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MessageColumns {
    pub blocks: bool,
    pub tool_calls: bool,
    pub tool_outputs: bool,
}

pub trait HistoryPorts: SessionStore {
    /// `loadThreadSkeleton(key, {forPrompts: true})`: id, role, partial, ctxPrefix, siblingCount, activeBranchIndex.
    /// With `machine`, whether `not_person_row_sql` holds, the history does not ask for those rows again.
    fn load_thread_skeleton(&self, session_key: &str) -> Vec<Value>;
    /// `loadThreadRows`: the lean rows of these skeleton rows.
    fn load_thread_rows(&self, rows: &[Value]) -> Vec<Value>;
    fn load_local_messages(&self, session_key: &str, columns: MessageColumns) -> Vec<Value>;
    /// `hydrateMessageBodies`: blocks and tool calls read back into these rows.
    fn hydrate_message_bodies(&self, rows: Vec<Value>, tool_outputs: bool) -> Vec<Value>;
    /// The ids `sql` selects among the messages of a session, its one parameter. `None`: the read failed.
    fn message_ids(&self, sql: &str, session_key: &str) -> Option<Vec<String>>;
    fn get_message_by_id(&self, id: &str) -> Option<Value>;
    /// `decodeCol` (`shared/message-blob.ts`).
    fn decode_column(&self, value: rusqlite::types::Value) -> Option<String>;
    fn flush_turn_body(&self, session_key: &str);
    /// `isStreaming`: the stream of the session, `{startedAt, isThinking, ...}`.
    fn is_streaming(&self, session_key: &str) -> Option<Value>;
    /// `getStreamContent`: `{content, thinking}`.
    fn stream_content(&self, session_key: &str) -> Option<Value>;
    fn broker_turn_state(&self, session_key: &str) -> BrokerTurnState;
    /// The boot still decides about this chat's turn, or is picking it up.
    fn boot_held(&self, session_key: &str) -> bool;
    /// The one writer of `messages` must run, in this order:
    /// `UPDATE messages SET parent_id = <parent of id> WHERE parent_id = <id>` and `DELETE FROM messages WHERE id = <id>`.
    fn delete_message_reparenting(&self, id: &str);
    /// `UPDATE messages SET partial = 0, end_reason = 'closed-outside' WHERE id = <id>`.
    fn close_partial(&self, id: &str);
    fn append_local_message(&self, session_key: &str, role: &str, content: &str);
    /// `turnLedger.stateOf`.
    fn turn_state(&self, session_key: &str) -> Option<Value>;
    fn compaction_markers(&self, session_key: &str) -> Value;
    /// `promptNumbers(thread, machineIds)`, as message id to number.
    fn prompt_numbers(&self, thread: &[Value], machine_ids: &[String]) -> serde_json::Map<String, Value>;
    /// `asReplayed(row, streamOfRow(stream, row.id))`.
    fn as_replayed(&self, row: Value, session_key: &str) -> Value;
    /// `withLiveToolTails(row, streamOfRow(stream, row.id)?.liveToolTails)`.
    fn with_live_tool_tails(&self, row: Value, session_key: &str) -> Value;
    /// `leanMessagesForHistory(leanMessagesForWire([row]))[0]`.
    fn lean_row(&self, row: Value) -> Value;
    /// `messageQuotaField` of a stored row of this chat; `None` when it cannot be told.
    fn quota_pct(&self, row: &Value, session_key: &str) -> Option<f64>;
    /// `withMediaSizes`, or the row itself where there are no media rules.
    fn with_media_sizes(&self, row: Value) -> Value;
    /// `getHistory` of the session's provider; `Ok(None)` when it has none.
    fn provider_history(&self, session_key: &str, limit: f64) -> Result<Option<Value>, String>;
    fn sessions_dir(&self) -> PathBuf;
    /// `readTranscriptJsonl`: the transcript, gzipped or not; `Ok(None)` when there is none.
    fn read_transcript(&self, path: &std::path::Path) -> Result<Option<String>, String>;
    /// `appendChatFind` (`shared/chat-find.ts`) over `messages`, into `result`.
    fn append_chat_find(&self, result: &mut Value, messages: &[Value], query: &str, match_case: bool);
}

pub trait MovePorts: SessionStore {
    fn agent_auth_ok(&self, headers: &HeaderMap) -> bool;
    /// `resolveRequestSigner(req).kind === "human"`.
    fn signer_is_human(&self, headers: &HeaderMap) -> bool;
    fn is_verified_person(&self, headers: &HeaderMap) -> bool;
    /// `personOnlyBody(action)`.
    fn person_only_body(&self, action: &str) -> Value;
    /// `CLIENT_PROJECT_PATH_ERROR` when `clientProjectPathRefused`.
    fn client_project_path_refusal(&self, headers: &HeaderMap, path: &str) -> Option<String>;
    fn canonical_project_path(&self, path: &str) -> String;
    /// `moveChat`: `{ok, status, error, code}` or `{ok: true, topic, undo, changed}`.
    /// `may_widen`: a verified person asked, so the move may loosen the chat's permissions.
    fn move_chat(&self, actor: &Value, topic_id: &str, to: &Value, may_widen: bool) -> Value;
    fn has_move_grant(&self, session_key: &str) -> bool;
    fn set_move_grant(&self, session_key: &str, granted: bool, by: &str);
}

pub trait OrchestratorPorts: SessionStore {
    fn count_topics(&self) -> i64;
    /// `requestIdentity(req)?.role === "guest"`.
    fn is_guest(&self, headers: &HeaderMap) -> bool;
    /// `ensureGlobalOrchestratorSession`; `template` is the topic to save if none is registered.
    /// Gives `{topic, created}`.
    fn ensure_global_orchestrator_session(&self, template: Value) -> Result<Value, String>;
    fn present_global_orchestrator_topic(&self, topic: &Value) -> Value;
    /// `setClosed(topicSubject(id), {archived: false})`.
    fn reopen_attention(&self, topic_id: &str);
}

pub trait SessionControlPorts: SessionStore {
    fn terminal_session(&self, session_key: &str) -> Option<Value>;
    /// `switchTopicCore`: `{ok, toTopicId}` or `{ok: false, code, message}`.
    fn switch_topic(&self, current: &Value, target_id: &str) -> Value;
    /// `createTopicCore`: the new topic.
    fn create_topic(&self, current: &Value, title: &str) -> Value;
    // `ProjectBinding` (`topics-projects.ts`).
    fn scaffold_project(&self, name: &str) -> Result<(String, bool), String>;
    fn bind_topic_to_project(&self, topic_id: &str, dir: &str, focus: bool, gesture: bool) -> bool;
    fn move_terminal_pane_to_project(&self, terminal: &Value, dir: &str);
    fn resolve_project_ref(&self, reference: &str, trust_raw_paths: bool) -> Option<String>;
    fn seed_chat_project_unless_card(&self, session_key: &str, name: &str);
}

/// The stream in flight, as `activeStreams` holds it. `token` tells one stream from the next.
#[derive(Debug, Clone, PartialEq)]
pub struct ActiveStreamView {
    pub token: u64,
    pub message_id: Option<String>,
    pub content: String,
    pub thinking: String,
}

pub trait AbortPorts: SessionStore {
    fn active_stream(&self, session_key: &str) -> Option<ActiveStreamView>;
    /// The provider of the chat (`codex` for the coordinator): is it connected?
    fn abort_provider_connected(&self, session_key: &str, coordinator: bool) -> Result<bool, String>;
    fn stops_subagents(&self, headers: &HeaderMap, cause: &Value) -> bool;
    fn stop_cause(&self, headers: &HeaderMap, cause: &Value) -> String;
    /// `isInternalRequest`: built by the server itself, never a client.
    fn is_internal_request(&self, headers: &HeaderMap) -> bool;
    fn is_machine_stop(&self, cause: &str) -> bool;
    fn machine_stop_tool_error(&self, cause: &str) -> String;
    fn write_queued_wakes_as_rows(&self, session_key: &str);
    fn stop_native_children_of(&self, session_key: &str) -> i64;
    /// `stopBackgroundOnly`, stopping the goal loop's wait; the answer when only that was left.
    fn stop_background_only(&self, session_key: &str, cause: &str) -> Option<Value>;
    fn message_parent_id(&self, message_id: &str) -> Option<String>;
    /// `recordTurnEnd(key, {...cancelled(cause, "POST /api/chat/abort"), turnId})`.
    fn record_turn_cancelled(&self, session_key: &str, cause: &str, turn_id: Option<&str>);
    fn note_ledger_stopped(&self, session_key: &str);
    /// `dropHandedOver` then `noteSteerHeld`: a person's Stop gives a phone its queue back.
    fn return_handed_over(&self, session_key: &str);
    fn log_stop_pressed(&self, session_key: &str, topic_id: Option<&str>);
    fn log_machine_stop(&self, session_key: &str, topic_id: Option<&str>, cause: &str, message_id: &str);
    /// `abort` (not awaited) and `unregisterStreamHandler`.
    fn provider_abort(&self, session_key: &str, cause: &str);
    fn abort_stream_controller(&self, session_key: &str, token: u64);
    fn release_human_hold(&self, session_key: &str, why: &str);
    fn load_local_messages(&self, session_key: &str) -> Vec<Value>;
    fn count_messages(&self, session_key: &str) -> i64;
    /// `shouldHonorClearMessages`: `{shouldWipe, ...}`.
    fn should_honor_clear(&self, stored: &[Value], count: i64) -> Value;
    fn save_local_messages(&self, session_key: &str, messages: &[Value]);
    /// Resets the provider session where `clearActionFor` says `reset`.
    fn reset_provider_session_if_resettable(&self, session_key: &str);
    /// `updateLastMessage` on row `row_id`: partial and streamedAt cleared, endReason `stopped`. The row after it.
    fn finalize_stopped_row(&self, session_key: &str, row_id: &str, content: &str, thinking: Option<&str>) -> Option<Value>;
    fn discard_if_empty_turn(&self, session_key: &str, row: Option<&Value>) -> Option<String>;
    /// `endStream`: the tool calls it closed.
    fn end_stream(&self, session_key: &str, closed_because: Option<&str>, cancel_questions: bool) -> Vec<Value>;
    fn leave_machine_stop_notice(&self, session_key: &str, topic_id: &str, cause: &str, answered_message_id: &str);
    /// `turnEnded(topicSubject(id), {})`.
    fn turn_ended(&self, topic_id: &str);
}

/// What `compactNow` answers.
pub struct Compaction {
    pub compacted: bool,
    pub busy: bool,
    pub before: f64,
    pub after: f64,
}

pub trait CommandPorts: SessionControlPorts {
    fn default_model_of_provider(&self, provider: Option<&str>) -> Option<String>;
    fn load_local_messages(&self, session_key: &str) -> Vec<Value>;
    fn save_local_messages(&self, session_key: &str, messages: &[Value]);
    /// `BASE_DIR` of the app: `/clear` leaves its backup under it.
    fn base_dir(&self) -> PathBuf;
    fn consume_fork(&self, session_key: &str);
    /// `clearActionFor(provider)`: `reset`, `in-band` or `none`.
    fn clear_action(&self, session_key: &str) -> String;
    fn reset_provider_session(&self, session_key: &str) -> Result<(), String>;
    fn send_to_session(&self, session_key: &str, text: &str) -> Result<(), String>;
    /// `refreshAndSay`; `what` is `model` or `effort`. The fields to add to the answer.
    fn refresh_and_say(&self, topic: &Value, what: &str) -> serde_json::Map<String, Value>;
    /// `None`: this engine does not compact on request.
    fn compact_now(&self, session_key: &str) -> Option<Compaction>;
    /// `insertCompactionMarkerIfNew`: the stored marker.
    fn insert_compaction_marker(&self, marker: Value) -> Value;
    /// `reasoningElsewhereMessage(declaredProviderName(provider, default))`.
    fn reasoning_message(&self, provider: Option<&str>) -> String;
    fn workspace_projects(&self) -> Vec<String>;
    fn project_id_for_topic(&self, topic_id: &str) -> Option<String>;
    fn topic_command_processes(&self, topic_id: &str) -> Vec<Value>;
    /// `listSessions` of the chat's provider: `Ok(None)` when it has none.
    fn list_provider_sessions(&self, topic_id: &str) -> Result<Option<Value>, String>;
    fn subagent_processes(&self, sessions: &Value) -> Vec<Value>;
    fn live_children(&self) -> Value;
    fn live_work(&self, topic: &Value) -> Value;
}

pub trait ForkPorts: SessionStore {
    fn is_side_question_topic_id(&self, id: &str) -> bool;
    fn side_question_topic_id(&self, uuid: &str) -> String;
    /// `deleteSideQuestion`, after the boot sweep is over.
    fn delete_side_question(&self, topic: &Value) -> Result<(), String>;
    /// `cleanupStaleSideQuestions`: how many it removed.
    fn cleanup_stale_side_questions(&self) -> Result<i64, String>;
    fn is_streaming(&self, session_key: &str) -> bool;
    /// `readChatTools(...)` is not empty-handed: the chat has a limited list of tools.
    fn has_limited_tools(&self, session_key: &str) -> bool;
    /// The name of the provider the chat would run on.
    fn resolve_fork_provider(&self, topic: &Value) -> Result<String, String>;
    fn fork_mode_for(&self, provider: &str) -> Option<String>;
    /// `loadActiveThread(key, {withBlocks: true})`.
    fn load_active_thread(&self, session_key: &str) -> Vec<Value>;
    fn fork_point_index(&self, thread: &[Value]) -> Option<usize>;
    /// `requestedChatTools`: `Err` when what was asked is not a list of names.
    fn requested_chat_tools(&self, tools: &Value) -> Result<Option<Vec<String>>, ()>;
    /// `forkPoint`: `{ref, at, text?}`.
    fn fork_point(&self, session_key: &str, at_text: Option<&str>) -> Option<Value>;
    fn cli_fork_blocker(&self, thread: &[Value], point: usize, last: Option<&Value>) -> Option<String>;
    fn copy_thread_for_fork(&self, thread: &[Value]) -> Vec<Value>;
    fn slugify(&self, name: &str) -> String;
    /// `SELECT COUNT(*) FROM topics`.
    fn count_topic_rows(&self) -> i64;
    /// One transaction: `plan.topic` saved, `plan.messages` saved under its key when not
    /// empty, `plan.fork` into `chat_forks`, `plan.tools` into the chat's tools when not
    /// null, `plan.claudeSession` into `claude_code_sessions` when not null.
    fn write_fork(&self, plan: &Value);
}

/// How the provider answered the request for a regenerated reply.
pub enum SessionReply {
    Ok,
    Refused { status: u16, text: String },
}

pub enum EditFailure {
    /// The request was aborted by its timeout.
    Aborted,
    Other(String),
}

pub trait EditPorts: SessionStore {
    fn get_message_by_id(&self, id: &str) -> Option<Value>;
    fn message_session_key(&self, id: &str) -> Option<String>;
    /// `getSubagentBySessionKey`: `{id, runtime}`.
    fn subagent_by_session_key(&self, session_key: &str) -> Option<Value>;
    fn is_adopted_subagent(&self, id: &str) -> bool;
    /// `autoreDaIdentita`: `{authorPersonId, authorDeviceId}`.
    fn author_of_request(&self, headers: &HeaderMap) -> Value;
    /// The rewrite of a root message, by the one writer of `messages`: a row with
    /// `sort_order` max+1, `parent_id` NULL and `branch_index` max root index+1, the
    /// author only on a user row, then `active_branches('__root__', key, index)`. Its id.
    fn create_root_sibling(&self, session_key: &str, role: &str, content: &Value, author: &Value) -> String;
    /// `createBranchMessage`: its id.
    fn create_branch_message(&self, session_key: &str, parent_id: &str, content: &Value, author: &Value) -> String;
    fn is_streaming(&self, session_key: &str) -> bool;
    fn is_turn_open(&self, session_key: &str) -> bool;
    /// The provider name of the chat.
    fn resolve_edit_provider(&self, topic: Option<&Value>) -> Result<String, String>;
    fn has_stream_http(&self, provider: &str) -> bool;
    fn load_active_thread(&self, session_key: &str) -> Vec<Value>;
    /// `regenerationPromptBlock` (`regenerate-evidence.ts`).
    fn regeneration_prompt_block(&self, evidence: &Value) -> String;
    /// As `IntakePort::told_with_mentions`, for the person who edits.
    fn told_with_mentions(&self, text: &str, _topic: Option<&Value>) -> String {
        topics_server_shared::shared::mention::with_mention_note(text)
    }
    /// The content of the files the thread cites: this pass has no tools to read them.
    fn cited_files(&self, _thread: &[Value]) -> String {
        String::new()
    }
    /// `adaptEnvelope(assembleTopicContext(...))`: `{history, userContent}`.
    fn assemble_context(&self, session_key: &str, provider: &str, user_content: &Value, message_id: &str, thread: &[Value]) -> Value;
    fn complete(&self, provider: &str, session_key: &str, messages: &[Value]) -> Result<String, EditFailure>;
    /// `streamHTTP`, with its five minute timeout.
    fn open_http_stream(&self, provider: &str, session_key: &str, messages: &[Value]) -> Result<SessionReply, EditFailure>;
    /// `createBranchPartialMessage`: its id.
    fn create_branch_partial(&self, session_key: &str, parent_id: &str) -> String;
    /// content, no partial, no streamedAt, endReason `done`.
    fn finish_row(&self, session_key: &str, row_id: &str, content: &str);
    fn start_stream(&self, session_key: &str, message_id: &str, provider: &str);
    fn turn_started(&self, topic_id: &str);
    /// `turnEnded`: `outcome` is `{turnId, outcome}` or `{}`.
    fn turn_ended(&self, topic_id: &str, outcome: Value);
    fn update_unread_count(&self, topic_id: &str);
    /// The gateway SSE consumer on the stream just opened, its bytes going to the
    /// client. It ends with `sessions::edit::stream_done` or `stream_cut`.
    fn pipe_stream(&self, session_key: &str, topic_id: Option<&str>, message_id: &str) -> axum::body::Body;
}
