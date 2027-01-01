//! `turn-spec.ts`: the first stdin line the turn host reads. The fields are in
//! the order the provider writes them.

use crate::engine::PersonWord;
use serde::Serialize;
use serde_json::Value;
use topics_server_core::js;

use crate::api::ToolSpec;
use crate::ports::SubagentPolicy;
use crate::tools::topics::TopicsToolContext;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Policy {
    pub allowed: Option<Vec<String>>,
    pub no_delegation: bool,
}

impl From<&SubagentPolicy> for Policy {
    fn from(p: &SubagentPolicy) -> Self {
        Self { allowed: p.allowed.clone(), no_delegation: p.no_delegation }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerRef {
    pub base_url: String,
    pub topics_home: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatProcesses {
    /// The host refuses it, and what it runs, even when listed.
    pub server_pid: u32,
    /// `pid:start` left running by earlier turns of this chat and its sub-agents.
    pub owned: Vec<String>,
}

/// The spec of a chat turn. The history is kept as JSON: its key order is the
/// one the host wrote, and the next request's cached prefix depends on it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnSpec {
    pub v: u32,
    pub session_key: String,
    pub model: String,
    pub effort: Option<String>,
    pub max_tokens: u64,
    pub system: String,
    pub reminder: String,
    pub history: Vec<Value>,
    pub calibration: Value,
    /// The agent's compaction ceiling in tokens; absent = the window's own.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compact_at_tokens: Option<f64>,
    /// What the person wrote in this chat: the host's compaction quotes it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub person_words: Option<Vec<PersonWord>>,
    /// The session's delegation counter; absent = this chat gets no nudge.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegation: Option<Value>,
    /// Every tool but the MCP fleet's, as the server composed them.
    pub tools: Vec<ToolSpec>,
    pub mcp_tools: Vec<ToolSpec>,
    pub policy: Option<Policy>,
    /// A chat with a list of tools of its own: no hook of the person who owns
    /// the installation speaks in it (CHAT-FORK-08). Absent for every other chat,
    /// sub-agents included.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub limited: bool,
    pub autonomy: String,
    pub workspace: String,
    pub topics: Option<TopicsToolContext>,
    /// Every Topics tool name, next to `topics`: the host has no table of its own.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topics_tools: Option<Vec<String>>,
    pub server: ServerRef,
    /// The server's provider hold at spawn.
    pub hold: Value,
    /// What the host's permission gate reads from the server (`host-guards.ts`).
    pub guards: Value,
    /// What the signal guard reads about the chat's own processes.
    pub processes: ChatProcesses,
}

impl TurnSpec {
    pub fn to_value(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }
}

/// The line a spec travels as.
pub fn spec_line(spec: &Value) -> String {
    format!("{}\n", js::stringify(spec))
}
