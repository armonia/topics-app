//! What the `external` modules need from files owned by other crates.
//! Topics and messages travel as the JSON Bun gives them.

use std::path::PathBuf;

use serde_json::Value;

/// `lib/external-claude-sessions.ts#ExternalClaudeSession`.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSession {
    pub session_id: String,
    pub cwd: String,
    pub project_path: Option<String>,
    pub project_id: Option<String>,
    pub branch: Option<String>,
    pub entrypoint: Option<String>,
    pub last_activity_ms: f64,
    /// `active` or `idle`.
    pub state: String,
    pub transcript_path: String,
}

/// What every census provider is asked with (`ScanOptions`).
#[derive(Debug, Clone, Default)]
pub struct ScanOptions {
    pub projects_dir: Option<PathBuf>,
    pub known_session_ids: std::collections::HashSet<String>,
    pub candidate_paths: Vec<String>,
    pub worktree_root: Option<String>,
    pub window_ms: Option<f64>,
    pub active_ms: Option<f64>,
    pub now_ms: Option<f64>,
    /// How old the dates of the files may be when another census read them.
    pub listing_max_age: std::time::Duration,
}

/// The project helpers of `lib/external-claude-sessions.ts`, and process liveness.
pub trait SessionProjects: Send + Sync {
    /// `resolveOwningProject`.
    fn owning_project(&self, cwd: &str, candidates: &[String]) -> Option<String>;
    /// `projectIdForPath`.
    fn project_id(&self, path: &str) -> String;
    /// `process.kill(pid, 0)`: true when it exists, another user's included.
    fn is_alive(&self, pid: f64) -> bool;
}

/// `usage/hub-project-budget.ts`.
pub trait ClientHub {
    fn is_client_folder(&self, folder: Option<&str>) -> bool;
    fn is_client_token(&self, token: &str) -> bool;
}

/// `shared/direct-endpoints.ts#isDirectProviderName`.
pub trait DirectProviders {
    fn is_direct_provider_name(&self, name: &str) -> bool;
}

/// `shared/prompt-number.ts#hasMachineMark`, on the blocks of a row.
pub trait MachineMarks {
    fn has_machine_mark(&self, blocks: Option<&Value>) -> bool;
}

/// What moving a chat needs: topics, the tree of sub-agents, the windows.
pub trait ChatMoveHost {
    fn topic_by_id(&self, id: &str) -> Option<Value>;
    fn topic_by_session_key(&self, session_key: &str) -> Option<Value>;
    /// `saveTopic`.
    fn save_topic(&self, topic: &Value) -> Result<(), String>;
    /// `reopenTopicFully`.
    fn reopen(&self, topic_id: &str);
    /// Tell every window the topic changed.
    fn announce(&self, topic_id: &str);
    fn is_global_coordinator(&self, session_key: &str) -> bool;
    fn cwd_of(&self, topic: &Value) -> String;
    /// `lib/project-listing.ts#listIfOnlyProjectChat`: may set `listed` on `topic`.
    fn list_if_only_project_chat(&self, topic: &mut Value);
    /// `subagent-store.getSubagent(key) ?? getSubagentBySessionKey(key)`, its parent.
    fn parent_of(&self, session_key: &str) -> Option<String>;
    /// `getSubagentBySessionKey`.
    fn subagent_row(&self, session_key: &str) -> Option<SubagentRow>;
    /// `pendingResultsOf(row).length`.
    fn pending_results(&self, row_id: &str) -> usize;
    fn release_subagent(&self, row_id: &str) -> Result<(), String>;
    fn reparent_subagent(&self, row_id: &str, parent_session_key: &str) -> Result<(), String>;
    /// `adoptChat`: false when it could not.
    fn adopt_chat(&self, chat: &AdoptedChat) -> bool;
}

#[derive(Debug, Clone)]
pub struct SubagentRow {
    pub id: String,
    pub parent_session_key: String,
    pub state: String,
}

#[derive(Debug, Clone)]
pub struct AdoptedChat {
    pub id: String,
    pub session_key: String,
    pub parent_session_key: String,
    pub name: String,
    pub cwd: String,
    pub adopted_by: String,
}

/// What archiving and reopening a topic need.
pub trait ArchiveHost {
    fn topic_by_id(&self, id: &str) -> Option<Value>;
    fn save_topic(&self, topic: &Value) -> Result<(), String>;
    /// `unread[topic_id].unreadCount`.
    fn unread_count(&self, topic_id: &str) -> f64;
    fn save_unread(&self, topic_id: &str, last_read_at: &str, unread_count: u32) -> Result<(), String>;
    fn broadcast(&self, frame: Value);
    /// `purgeTopicFromUiState`.
    fn purge_from_ui_state(&self, topic_id: &str) -> Result<(), String>;
    /// `restoreTopicInUiState`.
    fn restore_in_ui_state(&self, topic_id: &str);
    fn park_claude_session(&self, _session_key: &str) {}
    fn stop_processes(&self, _topic_id: &str) {}
    /// What the chat's own commands left running (`server-native-agent::host::chat_processes`).
    fn stop_chat_processes(&self, _topic_id: &str) {}
    fn record_retirement(&self, _topic_id: &str, _at: &str) {}
    fn clear_retirement(&self, topic_id: &str);
    fn cancel_pending_ask(&self, _session_key: &str, _reason: &str) {}
    /// `attention/store.setClosed(topicSubject(id), { archived })`.
    fn set_attention_closed(&self, topic_id: &str, archived: bool);
    /// The chat's evidence folder goes (`announceChatArchived`). No default, so no host forgets it.
    fn drop_evidence(&self, topic_id: &str);
}

/// `shared/tool-detail.ts#deriveToolDetail`: the detail as JSON.
pub trait ToolDetails {
    fn derive_tool_detail(&self, name: &str, args: Option<&Value>) -> Value;
}

#[derive(Debug, Clone, PartialEq)]
pub struct Numstat {
    pub path: String,
    pub added: f64,
    pub removed: f64,
    pub binary: bool,
}

/// One file of `lib/git-diff-stat.ts`. Negative counts mean binary.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct DiffStatEntry {
    pub path: String,
    pub status: String,
    pub additions: f64,
    pub deletions: f64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct TaskDiffRange {
    pub cwd: String,
    pub range: String,
    pub live: bool,
    /// `worktree`, `land-merge`, `delivery-commit`.
    pub source: String,
}

pub struct TaskRangeQuery<'a> {
    pub task_id: &'a str,
    /// The live worktree: folder and branch.
    pub worktree: Option<(&'a str, Option<&'a str>)>,
    pub repo_path: Option<&'a str>,
    pub delivery_branch: Option<&'a str>,
    pub delivery_commit: Option<&'a str>,
}

/// Git, as the changes of a topic read it (`worktree` and `tasks` crates).
pub trait ChangesGit: ToolDetails {
    /// `runGitRead`: exit code and stdout.
    fn git(&self, cwd: &str, args: &[&str]) -> (i32, String);
    /// `parsePorcelainZ`: path and two-letter status.
    fn parse_porcelain_z(&self, text: &str) -> Vec<(String, String)>;
    /// `parseNumstatZ`, one entry per path in its order.
    fn parse_numstat_z(&self, text: &str) -> Vec<Numstat>;
    /// `gitDiffStat`.
    fn diff_stat(&self, cwd: &str, range: &str, include_untracked: bool, untracked_cap: Option<usize>) -> Vec<DiffStatEntry>;
    /// `resolveTaskDiffRange`.
    fn task_diff_range(&self, query: &TaskRangeQuery) -> Option<TaskDiffRange>;
    /// `revsOfRange`: the `DiffRevs` JSON, or null.
    fn revs_of_range(&self, cwd: &str, range: &str, live: bool) -> Value;
}
