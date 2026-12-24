//! `server/lib/agent-bin-paths.ts`: the path an agent CLI was pointed at by hand.
//! The map lives in the app settings, which another slice owns and writes.

use std::path::Path;

use serde_json::{Map, Value};

use super::expand_home::expand_home_with;
use super::js_trim;
use crate::ports::AgentBinSettings;

pub const CLI_AGENT_IDS: [&str; 6] = ["claude-code", "codex", "opencode", "kimi-code", "gemini", "muse"];

/// The file name each CLI installs itself as, in the order of `CLI_AGENT_IDS`.
const CLI_AGENT_BIN_NAMES: [&str; 6] = ["claude", "codex", "opencode", "kimi", "gemini", "muse"];

pub fn is_cli_agent_id(value: &str) -> bool {
    CLI_AGENT_IDS.contains(&value)
}

pub fn cli_agent_bin_name(id: &str) -> Option<&'static str> {
    CLI_AGENT_IDS.iter().position(|known| *known == id).map(|i| CLI_AGENT_BIN_NAMES[i])
}

/// The stored map, tolerant of anything that is not the shape we wrote.
pub fn parse_agent_bin_paths(raw: Option<&str>) -> Map<String, Value> {
    let mut out = Map::new();
    let Some(Ok(Value::Object(parsed))) = raw.map(serde_json::from_str::<Value>) else {
        return out;
    };
    for (key, value) in parsed {
        if let Some(text) = value.as_str().map(js_trim).filter(|t| !t.is_empty()) {
            if is_cli_agent_id(&key) {
                out.insert(key, text.into());
            }
        }
    }
    out
}

pub fn read_agent_bin_paths(settings: &dyn AgentBinSettings) -> Map<String, Value> {
    parse_agent_bin_paths(settings.agent_bin_paths().as_deref())
}

/// The override for one agent, or nothing when there is none or its file is gone.
pub fn agent_bin_path(settings: &dyn AgentBinSettings, id: &str, home: &str) -> Option<String> {
    let map = read_agent_bin_paths(settings);
    let expanded = expand_home_with(map.get(id)?.as_str()?, home);
    Path::new(&expanded).exists().then_some(expanded)
}

/// The settings value after setting (or, with `None`, clearing) one override.
/// `None` clears the whole setting.
pub fn next_agent_bin_paths(raw: Option<&str>, id: &str, path: Option<&str>) -> Option<String> {
    let mut map = parse_agent_bin_paths(raw);
    match path {
        Some(path) => {
            map.insert(id.into(), js_trim(path).into());
        }
        None => {
            map.shift_remove(id);
        }
    }
    (!map.is_empty()).then(|| Value::Object(map).to_string())
}

pub fn write_agent_bin_path(settings: &dyn AgentBinSettings, id: &str, path: Option<&str>) {
    let next = next_agent_bin_paths(settings.agent_bin_paths().as_deref(), id, path);
    settings.set_agent_bin_paths(next);
}
