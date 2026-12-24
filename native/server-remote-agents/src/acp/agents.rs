//! Which ACP agents are known and how each is started. A table, not code.

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::Value;

use super::js;

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct AgentSpec {
    /// The name of the provider in the registry.
    pub name: String,
    /// Looked up in `PATH` unless it is a path.
    pub command: String,
    pub args: Vec<String>,
    /// Extra variables, over the allowed ones.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
}

pub fn known_agents() -> Vec<AgentSpec> {
    [("gemini", "--acp"), ("jcode", "acp")]
        .into_iter()
        .map(|(name, arg)| AgentSpec { name: name.into(), command: name.into(), args: vec![arg.into()], env: None })
        .collect()
}

/// The agents declared in `ACP_AGENTS` (a JSON array) and how many entries were
/// unreadable. A malformed variable must not stop the server from starting.
pub fn parse_agents_env(raw: Option<&str>) -> (Vec<AgentSpec>, usize) {
    let Some(raw) = raw.filter(|raw| !js::trim(raw).is_empty()) else { return (vec![], 0) };
    let list = match js::parse(raw) {
        Some(Value::Array(list)) => list,
        Some(one) => vec![one],
        None => return (vec![], 1),
    };
    let agents: Vec<_> = list.iter().filter_map(agent_spec).collect();
    let skipped = list.len() - agents.len();
    (agents, skipped)
}

fn agent_spec(entry: &Value) -> Option<AgentSpec> {
    let command = js::trim(js::text(entry, "command"));
    let declared = js::trim(js::text(entry, "name"));
    let name = if declared.is_empty() { js::trim(command.rsplit('/').next()?) } else { declared };
    if command.is_empty() || name.is_empty() {
        return None;
    }
    let args = entry.get("args").and_then(Value::as_array);
    let env: BTreeMap<_, _> = entry
        .get("env")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_owned())))
        .collect();
    Some(AgentSpec {
        name: name.to_owned(),
        command: command.to_owned(),
        args: args.into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect(),
        env: (!env.is_empty()).then_some(env),
    })
}

/// Known plus declared. A declared agent replaces, in place, the one of the same name.
pub fn merge_agents(known: &[AgentSpec], declared: &[AgentSpec]) -> Vec<AgentSpec> {
    let mut merged: Vec<AgentSpec> = Vec::new();
    for spec in known.iter().chain(declared) {
        match merged.iter_mut().find(|m| m.name == spec.name) {
            Some(same) => *same = spec.clone(),
            None => merged.push(spec.clone()),
        }
    }
    merged
}
