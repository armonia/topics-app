//! The person's own choices about the agents' tools, in one small file
//! (`server/lib/agent-tools-settings.ts`). The app data folder is given.

use super::js;
use serde::Serialize;
use serde_json::{Map, Value};
use std::io;
use std::path::Path;

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentToolsSettings {
    pub extra_mcp_files: Vec<String>,
    pub extra_skill_dirs: Vec<String>,
    pub parked_mcp: Vec<String>,
    pub agent_filters: Map<String, Value>,
}

const FILE: &str = "agent-tools.json";

/// Non blank strings, trimmed, without duplicates.
fn strings(value: Option<&Value>) -> Vec<String> {
    let Some(Value::Array(items)) = value else { return Vec::new() };
    let mut seen = std::collections::HashSet::new();
    items
        .iter()
        .filter_map(Value::as_str)
        .map(js::trim)
        .filter(|v| !v.is_empty() && seen.insert(*v))
        .map(str::to_string)
        .collect()
}

fn agent_filters(value: Option<&Value>) -> Map<String, Value> {
    let mut out = Map::new();
    for (id, raw) in value.map(js::entries).unwrap_or_default() {
        let Some(mode) = raw.get("mode").and_then(Value::as_str).filter(|m| matches!(*m, "all" | "selected")) else {
            continue;
        };
        let mut filter = Map::new();
        filter.insert("mode".into(), mode.into());
        filter.insert("servers".into(), strings(raw.get("servers")).into());
        out.insert(id, Value::Object(filter));
    }
    out
}

pub fn read_agent_tools_settings(data_dir: &Path) -> AgentToolsSettings {
    let raw = std::fs::read(data_dir.join(FILE))
        .ok()
        .and_then(|b| js::parse(&String::from_utf8_lossy(&b)))
        .unwrap_or(Value::Null);
    AgentToolsSettings {
        extra_mcp_files: strings(raw.get("extraMcpFiles")),
        extra_skill_dirs: strings(raw.get("extraSkillDirs")),
        parked_mcp: strings(raw.get("parkedMcp")),
        agent_filters: agent_filters(raw.get("agentFilters")),
    }
}

/// `next` is a partial settings object: an absent or `null` key keeps the current value.
pub fn write_agent_tools_settings(data_dir: &Path, next: &Value) -> io::Result<AgentToolsSettings> {
    let current = read_agent_tools_settings(data_dir);
    let pick = |key: &str, now: Vec<String>| match next.get(key).filter(|v| !v.is_null()) {
        Some(v) => strings(Some(v)),
        None => strings(Some(&now.into())),
    };
    let merged = AgentToolsSettings {
        extra_mcp_files: pick("extraMcpFiles", current.extra_mcp_files),
        extra_skill_dirs: pick("extraSkillDirs", current.extra_skill_dirs),
        parked_mcp: pick("parkedMcp", current.parked_mcp),
        agent_filters: match next.get("agentFilters").filter(|v| truthy(v)) {
            Some(v) => agent_filters(Some(v)),
            None => current.agent_filters,
        },
    };
    std::fs::create_dir_all(data_dir)?;
    std::fs::write(data_dir.join(FILE), serde_json::to_string_pretty(&merged)?)?;
    Ok(merged)
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// One agent's filter, merged over the current settings.
pub fn write_agent_tool_filter(data_dir: &Path, agent_id: &str, filter: &Value) -> io::Result<AgentToolsSettings> {
    let mut filters = read_agent_tools_settings(data_dir).agent_filters;
    filters.insert(agent_id.to_string(), filter.clone());
    let mut next = Map::new();
    next.insert("agentFilters".into(), Value::Object(filters));
    write_agent_tools_settings(data_dir, &Value::Object(next))
}
