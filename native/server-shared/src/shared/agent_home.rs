//! `shared/agent-home.ts`: which always-on agent a folder belongs to.

use crate::shared::types::js_trim;

const AGENTS_DIR: &str = "/.topics/agents/";

/// The main agent: a channel chat that names no agent of its own is its.
pub const MAIN_AGENT: &str = "jarvis";

/// Friendly names of the agents we know; any other shows its folder id.
const AGENT_NAMES: &[(&str, &str)] = &[("jarvis", "Jarvis"), ("gtm", "Visione")];

/// The agent that owns a folder: `~/.topics/agents/gtm/...` is `gtm`.
pub fn agent_of_path(path: Option<&str>) -> Option<String> {
    let path = path.filter(|p| !p.is_empty() && p.contains("agents"))?;
    let forward = path.replace('\\', "/");
    let p = format!("{}/", forward.trim_end_matches('/'));
    let at = p.find(AGENTS_DIR)?;
    p[at + AGENTS_DIR.len()..].split('/').next().filter(|id| !id.is_empty()).map(str::to_string)
}

pub fn is_agent_path(path: Option<&str>) -> bool {
    agent_of_path(path).is_some()
}

/// The friendly name of an agent, else its folder id.
pub fn agent_name(id: &str) -> String {
    AGENT_NAMES.iter().find(|(known, _)| *known == id).map_or(id, |(_, name)| name).to_string()
}

/// The agent id a display name or id stands for, or `None`.
pub fn agent_id_of_name(name: Option<&str>) -> Option<&'static str> {
    let n = js_trim(name?).to_lowercase();
    if n.is_empty() {
        return None;
    }
    AGENT_NAMES.iter().find(|(id, friendly)| *id == n || friendly.to_lowercase() == n).map(|(id, _)| *id)
}
