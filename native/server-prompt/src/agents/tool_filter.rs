//! `server/agents/tool-filter.ts`: what a turn may use, by name.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::registry::{resolve_agent_id_for_workspace, AgentRecord};
use crate::jsx;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FilterMode {
    #[default]
    All,
    Selected,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct AgentToolFilter {
    pub mode: FilterMode,
    pub servers: Vec<String>,
}

/// `settings.agentFilters`.
pub type AgentFilters = HashMap<String, AgentToolFilter>;

/// One server of the live MCP fleet: its name and the prefixed tools it mounted.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct FleetServer {
    pub name: String,
    pub tools: Vec<String>,
}

pub fn resolve_agent_tool_filter(agent_id: Option<&str>, filters: &AgentFilters) -> AgentToolFilter {
    agent_id.filter(|id| !id.is_empty()).and_then(|id| filters.get(id)).cloned().unwrap_or_default()
}

pub fn filter_by_name<T>(filter: &AgentToolFilter, mut items: Vec<T>, name: impl Fn(&T) -> &str) -> Vec<T> {
    if filter.mode != FilterMode::All {
        items.retain(|item| filter.servers.iter().any(|s| s == name(item)));
    }
    items
}

pub fn filter_mcp_tool_specs_for_agent<T>(
    agent_id: Option<&str>,
    filters: &AgentFilters,
    fleet: &[FleetServer],
    mut specs: Vec<T>,
    name: impl Fn(&T) -> &str,
) -> Vec<T> {
    let filter = resolve_agent_tool_filter(agent_id, filters);
    if filter.mode == FilterMode::All {
        return specs;
    }
    let allowed: HashSet<&str> = fleet
        .iter()
        .filter(|s| filter.servers.contains(&s.name))
        .flat_map(|s| s.tools.iter().map(String::as_str))
        .collect();
    specs.retain(|spec| allowed.contains(name(spec)));
    specs
}

/// The whole chain a turn runs: the agent of this workspace, then its filter.
pub fn turn_tool_specs_for<T>(
    workspace: Option<&str>,
    agents: &[AgentRecord],
    filters: &AgentFilters,
    fleet: &[FleetServer],
    specs: Vec<T>,
    name: impl Fn(&T) -> &str,
) -> Vec<T> {
    filter_mcp_tool_specs_for_agent(resolve_agent_id_for_workspace(workspace, agents), filters, fleet, specs, name)
}

/// A filter from a request body.
pub fn parse_agent_tool_filter(body: &Value) -> Result<AgentToolFilter, String> {
    let mode = match body.get("mode").and_then(Value::as_str) {
        Some("all") => FilterMode::All,
        Some("selected") => FilterMode::Selected,
        _ => return Err("mode must be 'all' or 'selected'".into()),
    };
    let mut servers: Vec<String> = Vec::new();
    for s in body.get("servers").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
        if !jsx::trim(s).is_empty() && !servers.iter().any(|seen| seen == s) {
            servers.push(s.to_string());
        }
    }
    Ok(AgentToolFilter { mode, servers })
}
