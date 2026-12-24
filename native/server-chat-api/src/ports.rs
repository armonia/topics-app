//! What this crate needs from the other cards, one trait per area. The wiring
//! is not ours: the tests use fakes.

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
}
