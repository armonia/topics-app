//! `shared/agent-tools.ts`: the agents' tools as one inventory.

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::shared::types::wire_enum;

wire_enum! {
    AgentToolMcpState {
        Active = "active",
        Parked = "parked",
        NeedsAuth = "needs-auth",
        Failed = "failed",
    }
}

wire_enum! {
    McpTransport {
        Http = "http",
        Stdio = "stdio",
    }
}

wire_enum! {
    AgentToolSourceKind {
        Mcp = "mcp",
        Skills = "skills",
    }
}

wire_enum! {
    AgentToolFilterMode {
        All = "all",
        Selected = "selected",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentToolMcp {
    pub name: String,
    pub state: AgentToolMcpState,
    pub transport: Option<McpTransport>,
    pub tool_count: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub source: String,
    pub parked_by_user: bool,
    pub agents: Vec<String>,
    pub tokens: Option<f64>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AgentToolSkill {
    pub name: String,
    pub description: String,
    pub source: String,
    pub tokens: f64,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AgentToolCli {
    pub id: String,
    pub name: String,
    pub installed: bool,
    pub path: Option<String>,
    pub install: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AgentToolSource {
    pub kind: AgentToolSourceKind,
    pub label: String,
    pub found: bool,
    pub extra: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AgentToolFilter {
    pub mode: AgentToolFilterMode,
    pub servers: Vec<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AgentWithFilter {
    pub id: String,
    pub name: String,
    pub filter: AgentToolFilter,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenWeight {
    pub always_on: f64,
    pub on_demand: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentToolsInventory {
    pub mcp: Vec<AgentToolMcp>,
    pub skills: Vec<AgentToolSkill>,
    pub clis: Vec<AgentToolCli>,
    pub sources: Vec<AgentToolSource>,
    pub agents: Vec<AgentWithFilter>,
    pub token_weight: TokenWeight,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentToolsSettings {
    pub extra_mcp_files: Vec<String>,
    pub extra_skill_dirs: Vec<String>,
    pub parked_mcp: Vec<String>,
    pub agent_filters: IndexMap<String, AgentToolFilter>,
}
