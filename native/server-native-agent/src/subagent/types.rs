//! The shapes of a sub-agent row and of a turn's result, as `subagent-store.ts`
//! and `subagent-result.ts` write them.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// A chat as the host holds it. The whole object travels, so that saving it
/// back loses no field this module does not know.
pub type Topic = Map<String, Value>;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SubagentRow {
    pub id: String,
    pub parent_session_key: String,
    pub name: String,
    pub model: Option<String>,
    pub agent_type: Option<String>,
    pub effort: Option<String>,
    pub prompt_snippet: Option<String>,
    pub cwd: String,
    pub branch: Option<String>,
    pub claude_session_id: Option<String>,
    /// `running`, `retired`, `stopped` or `lost`.
    pub state: String,
    pub turns_reported: i64,
    pub reported_at: Option<String>,
    pub created_at: String,
    pub ended_at: Option<String>,
    /// `topics` or `claude-code`.
    pub runtime: String,
    pub session_key: Option<String>,
    pub tools: Option<Vec<String>>,
    pub remote_machine_id: Option<String>,
    pub remote_run_id: Option<String>,
}

/// What `insertSubagent` writes for a new native child.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewSubagent {
    pub id: String,
    pub parent_session_key: String,
    pub name: String,
    pub model: Option<String>,
    pub agent_type: Option<String>,
    pub effort: Option<String>,
    pub prompt_snippet: Option<String>,
    pub cwd: String,
    pub branch: Option<String>,
    pub claude_session_id: Option<String>,
    pub created_at: String,
    pub runtime: String,
    pub session_key: Option<String>,
    pub tools: Option<Vec<String>>,
    /// `asked` or `default`.
    pub runtime_reason: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Reason {
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(rename = "exitCode", default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i64>,
}

impl Reason {
    pub fn code(code: &str) -> Self {
        Self { code: code.into(), ..Self::default() }
    }

    pub fn with(code: &str, detail: impl Into<String>) -> Self {
        Self { code: code.into(), detail: Some(detail.into()), exit_code: None }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Outcome {
    /// `completed`, `failed`, `stopped`, `undelivered` or `lost`.
    pub status: String,
    pub partial: bool,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<Reason>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SubAgentResult {
    #[serde(flatten)]
    pub outcome: Outcome,
    pub agent_id: String,
    pub name: String,
    pub turn: i64,
    pub model: Option<String>,
    pub agent_type: Option<String>,
    pub duration_ms: Option<i64>,
    pub cwd: String,
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub stopped_by_parent: bool,
    /// The card is already a row of the parent chat.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub row_written: bool,
}

impl SubAgentResult {
    /// `resultKey`: one delivery per agent and turn; `undelivered` apart, so an
    /// early "never arrived" does not swallow the turn's real end.
    pub fn key(&self) -> String {
        let suffix = if self.outcome.status == "undelivered" { ":undelivered" } else { "" };
        format!("{}:{}{suffix}", self.agent_id, self.turn)
    }
}

/// A row of a chat, the fields this module reads.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StoredMessage {
    pub id: String,
    pub role: String,
    pub content: String,
    pub timestamp: String,
    pub tool_calls: Option<Vec<ToolCallRow>>,
    pub latency_ms: Option<f64>,
    pub usage_prompt_tokens: Option<f64>,
    pub usage_completion_tokens: Option<f64>,
    pub cache_read_tokens: Option<f64>,
    pub cache_creation_tokens: Option<f64>,
    #[serde(rename = "cacheCreation1hTokens")]
    pub cache_creation_1h_tokens: Option<f64>,
    pub cost_cents: Option<f64>,
    pub model: Option<String>,
    pub blocks: Option<Value>,
}

/// The flag on the text block of a row the server wrote into a chat on its own,
/// such as the note about the preview.
pub const SYSTEM_NOTE_FLAG: &str = "systemNote";

impl StoredMessage {
    /// Words of the assistant: an `assistant` row that is not a server note.
    pub fn is_reply(&self) -> bool {
        let noted = self.blocks.as_ref().and_then(Value::as_array).is_some_and(|blocks| blocks.iter().any(|b| b[SYSTEM_NOTE_FLAG] == true));
        self.role == "assistant" && !noted
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ToolCallRow {
    pub name: String,
    pub args: Value,
}

/// One row of `usage_records`, for the ledger's writer.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct UsageRow {
    pub timestamp: i64,
    pub session_key: String,
    pub topic_id: Option<String>,
    pub model: String,
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub total_tokens: f64,
    pub cost_usd: f64,
    pub purpose: &'static str,
    pub provider: &'static str,
    pub cache_read_tokens: f64,
    pub cache_creation_tokens: f64,
    pub cache_creation_1h_tokens: f64,
    pub measured: i64,
    pub project_path: Option<String>,
}

/// A live `spawn_agent` child with a terminal, or one rebuilt from its row.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChildRef {
    pub id: String,
    pub name: String,
    pub cwd: String,
    pub created_at: String,
    pub claude_session_id: Option<String>,
    pub parent_session_key: Option<String>,
    pub spawn_prompt_snippet: Option<String>,
}

/// The live state of a child as its strip and card show it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Phase {
    WaitingPrompt,
    Working,
    WaitingResults,
    Finished,
}

/// What a result handler is handed (`SubAgentExitInfo` without its callbacks:
/// the host calls `Runtime::settle_result` and `Runtime::mark_row_written`).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExitInfo {
    pub parent_session_key: String,
    pub child_id: String,
    pub name: String,
    pub outcome: Outcome,
    pub exit_code: Option<i64>,
    pub branch: Option<String>,
    pub turn: i64,
    pub model: Option<String>,
    pub agent_type: Option<String>,
    pub duration_ms: Option<i64>,
    pub cwd: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub stopped_by_parent: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub row_written: bool,
}
