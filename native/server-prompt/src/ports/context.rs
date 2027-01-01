//! Ports of the context assembly: what `server/context/`, `routes/chat-context.ts`
//! and `boot/resolve-context-topic.ts` import from files of other areas.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The fields of a `Topic` this crate reads. Built by whoever owns topics.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TopicView {
    pub id: String,
    pub name: String,
    pub session_key: String,
    pub model: Option<String>,
    pub project_path: Option<String>,
    pub worktree_id: Option<String>,
    pub system_prompt: Option<String>,
    pub context_files: Vec<String>,
    pub pinned_messages: Vec<String>,
    pub disabled_context_sources: Vec<String>,
    pub mcp_policy: Option<String>,
    pub fast_mode: bool,
}

/// A rules or memory file read by `lib/native-parity.ts`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct SourceFile {
    pub path: String,
    pub content: String,
}

pub trait ContextPorts {
    /// `ctx.getTopicBySessionKey`.
    fn topic_by_session_key(&self, session_key: &str) -> Option<TopicView>;
    /// `ctx.getTopicById`.
    fn topic_by_id(&self, id: &str) -> Option<TopicView>;
    /// `ctx.resolveTopicCwd`.
    fn resolve_topic_cwd(&self, topic: &TopicView) -> Option<String>;
    /// `ctx.setTopicBrowserState`: the `topics` table has another writer.
    fn set_topic_browser_state(&self, topic_id: &str, state: &Value) -> Result<(), String>;
    /// `isGlobalOrchestratorSession` (services/global-orchestrator-session).
    fn is_global_orchestrator(&self, session_key: &str) -> bool;
    /// A chat made with a list of tools (CHAT-FORK-06).
    fn is_limited_chat(&self, session_key: &str) -> bool;
    /// `isEligibleGlobalOrchestratorSession`.
    fn is_eligible_global_orchestrator(&self, session_key: &str) -> bool;
    /// `goalContextContent(getActiveGoal(db, topicId))`: `Some` iff there is an
    /// active goal, `Err` when the query fails (services/goals).
    fn active_goal_context(&self, topic_id: &str) -> Result<Option<String>, String>;
    /// `openQuestionsContextContent(listOpenQuestions(db, topicId))`: `Some` iff
    /// a question is open (OPENQ-15), `Err` when the query fails.
    fn open_questions_context(&self, topic_id: &str) -> Result<Option<String>, String>;
    /// `goalToolsHintContent()`.
    fn goal_tools_hint(&self) -> String;
    /// `languageDirective()` (lib/topics-agent-prompt).
    fn language_directive(&self) -> String;
    /// `nativeWorkingDir(cwd)` (lib/native-parity).
    fn native_working_dir(&self, topic_cwd: Option<&str>) -> String;
    /// `readClaudeMemoryIndex(cwd)`.
    fn claude_memory_index(&self, cwd: &str) -> Option<SourceFile>;
    /// `readUserRulesSource()`.
    fn user_rules(&self) -> Option<SourceFile>;
    /// `skillsBlock()`, empty when there is no skill.
    fn skills_block(&self) -> String;
    /// `skillDirs()[0]` (lib/slash-command-source).
    fn first_skill_dir(&self) -> Option<String>;
    /// `instanceEntryPath(TOPIC_MEMORY, { stateDir })` (lib/instance-files).
    fn topic_memory_dir(&self) -> String;
    /// `declaredWindowForModel` (usage/declared-windows).
    fn declared_window(&self, model: Option<&str>) -> Option<u64>;
    /// `evidenceFolderOfChat(db, topic)` (services/chat-evidence).
    fn evidence_folder(&self, topic_id: &str, session_key: &str) -> String;
    /// `os.homedir()`.
    fn home_dir(&self) -> String;
}
