//! What this crate needs from the other cards, one trait per area. The wiring
//! is not ours: the tests use fakes.

// ---------------------------------------------------------------- sessions ---
//
// History, fork, edit, move, coordinator, session control, abort and commands.
// Topics and messages travel as `serde_json::Value` in the wire shape
// (camelCase). The methods may block: the handlers are synchronous and the
// wiring runs them off the async threads.

use crate::policy::BrokerTurnState;
use axum::http::HeaderMap;
use serde_json::Value;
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
    fn load_thread_skeleton(&self, session_key: &str) -> Vec<Value>;
    /// `loadThreadRows`: the lean rows of these skeleton rows.
    fn load_thread_rows(&self, rows: &[Value]) -> Vec<Value>;
    fn load_local_messages(&self, session_key: &str, columns: MessageColumns) -> Vec<Value>;
    /// `hydrateMessageBodies`: blocks and tool calls read back into these rows.
    fn hydrate_message_bodies(&self, rows: Vec<Value>, tool_outputs: bool) -> Vec<Value>;
    fn get_message_by_id(&self, id: &str) -> Option<Value>;
    /// `decodeCol` (`shared/message-blob.ts`).
    fn decode_column(&self, value: rusqlite::types::Value) -> Option<String>;
    fn flush_turn_body(&self, session_key: &str);
    /// `isStreaming`: the stream of the session, `{startedAt, isThinking, ...}`.
    fn is_streaming(&self, session_key: &str) -> Option<Value>;
    /// `getStreamContent`: `{content, thinking}`.
    fn stream_content(&self, session_key: &str) -> Option<Value>;
    fn broker_turn_state(&self, session_key: &str) -> BrokerTurnState;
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
    fn move_chat(&self, actor: &Value, topic_id: &str, to: &Value) -> Value;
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
pub enum HttpReply {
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
    /// `adaptEnvelope(assembleTopicContext(...))`: `{history, userContent}`.
    fn assemble_context(&self, session_key: &str, provider: &str, user_content: &Value, message_id: &str, thread: &[Value]) -> Value;
    fn complete(&self, provider: &str, session_key: &str, messages: &[Value]) -> Result<String, EditFailure>;
    /// `streamHTTP`, with its five minute timeout.
    fn open_http_stream(&self, provider: &str, session_key: &str, messages: &[Value]) -> Result<HttpReply, EditFailure>;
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
