//! `server/agents/registry.ts`: who the agents are, read from `engine.json` and
//! each workspace's `IDENTITY.md`.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use unicode_normalization::UnicodeNormalization;

use super::files::{entries, pretty, read_json, read_utf8, safe_write};
use super::identity;
use crate::jsx;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentRecord {
    pub id: String,
    pub name: String,
    pub job: String,
    pub workspace: String,
}

/// The channel engine's home: `JARVIS_CHANNELS_HOME`, else its standard folder.
pub fn registry_home(channels_home: Option<&str>, home: &Path) -> PathBuf {
    match channels_home.map(jsx::trim).filter(|s| !s.is_empty()) {
        Some(dir) => PathBuf::from(dir),
        None => home.join("Library").join("Application Support").join("jarvis-channels"),
    }
}

/// `engine.agents ?? {}`, with the `TypeError` of a `null` document.
fn agents_of(engine: &Value) -> Result<Vec<(String, Value)>, String> {
    if engine.is_null() {
        return Err("null is not an object (evaluating 'engine.agents')".into());
    }
    Ok(engine.get("agents").map(entries).unwrap_or_default())
}

fn engine_of(home: &Path) -> Option<Value> {
    if home.as_os_str().is_empty() {
        return None;
    }
    read_json(&home.join("engine.json")).ok()
}

/// Which agent owns a channel account.
#[derive(Debug, Default)]
pub struct AccountOwners {
    owners: HashMap<String, String>,
    default_agent: String,
}

impl AccountOwners {
    pub fn agent(&self, account: &str) -> &str {
        self.owners.get(account).map_or(&self.default_agent, String::as_str)
    }
}

pub fn account_to_agent(home: &Path) -> Result<AccountOwners, String> {
    let mut out = AccountOwners::default();
    let Some(engine) = engine_of(home) else { return Ok(out) };
    let agents: Vec<_> = agents_of(&engine)?.into_iter().filter(|(_, def)| def.get("workspace").is_some_and(Value::is_string)).collect();
    for (id, def) in &agents {
        let account = def.get("account").unwrap_or(&Value::Null);
        let truthy = match account {
            Value::Null | Value::Bool(false) => false,
            Value::String(s) => !s.is_empty(),
            Value::Number(n) => n.as_f64() != Some(0.0),
            _ => true,
        };
        if truthy {
            // A non-string account never matches a lookup; it only leaves the default.
            if let Some(account) = account.as_str() {
                out.owners.insert(account.to_string(), id.clone());
            }
        } else if out.default_agent.is_empty() {
            out.default_agent = id.clone();
        }
    }
    if out.default_agent.is_empty() {
        out.default_agent = agents.first().map(|a| a.0.clone()).unwrap_or_default();
    }
    Ok(out)
}

/// `(name, job)` from `IDENTITY.md`. Missing file: both empty. A file that
/// exists and cannot be read is an error, as in Bun.
pub fn read_identity(workspace: &Path) -> Result<(String, String), String> {
    let file = workspace.join("IDENTITY.md");
    if !file.exists() {
        return Ok(Default::default());
    }
    Ok(identity::parse(&read_utf8(&file).map_err(|e| e.to_string())?))
}

/// Every agent the engine's config declares, in declaration order.
pub fn read_agents(home: &Path, expand: impl Fn(&str) -> String) -> Result<Vec<AgentRecord>, String> {
    let Some(engine) = engine_of(home) else { return Ok(Vec::new()) };
    let mut out = Vec::new();
    for (id, def) in agents_of(&engine)? {
        let Some(workspace) = def.get("workspace").and_then(Value::as_str) else { continue };
        let workspace = expand(workspace);
        let (name, job) = read_identity(Path::new(&workspace))?;
        out.push(AgentRecord { name: if name.is_empty() { id.clone() } else { name }, id, job, workspace });
    }
    Ok(out)
}

/// The agent whose own folder is this workspace.
pub fn resolve_agent_id_for_workspace<'a>(workspace: Option<&str>, agents: &'a [AgentRecord]) -> Option<&'a str> {
    let normalized = workspace.filter(|w| !w.is_empty())?.trim_end_matches('/');
    agents.iter().find(|a| a.workspace.trim_end_matches('/') == normalized).map(|a| a.id.as_str())
}

pub fn slugify_agent_id(name: &str) -> Result<String, String> {
    let stripped: String = name.nfd().filter(|c| !('\u{300}'..='\u{36f}').contains(c)).collect();
    let id = stripped
        .to_lowercase()
        .split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit()))
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    if id.is_empty() {
        return Err("name produces no usable id".into());
    }
    Ok(id)
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct NewAgent {
    pub name: Option<String>,
    pub job: Option<String>,
    pub character: Option<String>,
}

/// A new folder with `IDENTITY.md` plus one entry in `engine.json` (backed up first).
pub fn create_agent(home: &Path, agents_root: &Path, input: &NewAgent, now_ms: i64) -> Result<AgentRecord, String> {
    if home.as_os_str().is_empty() {
        return Err("no engine configured".into());
    }
    let trimmed = |v: &Option<String>| v.as_deref().map(jsx::trim).unwrap_or_default().to_string();
    let name = trimmed(&input.name);
    if name.is_empty() {
        return Err("name required".into());
    }
    let job = trimmed(&input.job);
    if job.is_empty() {
        return Err("job required".into());
    }
    let id = slugify_agent_id(&name)?;

    let engine_file = home.join("engine.json");
    let mut engine = if engine_file.exists() { read_json(&engine_file)? } else { Value::Object(Map::new()) };
    let not_an_object = || "engine.json is not an object".to_string();
    let root = match &mut engine {
        Value::Object(map) => Some(map),
        Value::Array(_) => None,
        _ => return Err(not_an_object()),
    };
    let mut detached = Value::Null;
    let agents = match root {
        Some(map) => {
            let slot = map.entry("agents").or_insert(Value::Null);
            if slot.is_null() {
                *slot = Value::Object(Map::new());
            }
            slot
        }
        None => &mut detached,
    };
    // `engine.agents["constructor"]` is truthy on any JavaScript object.
    let taken = id == "constructor" || agents.get(&id).is_some_and(|v| !matches!(v, Value::Null | Value::Bool(false)));
    if taken {
        return Err(format!("agent {id} already exists"));
    }

    let workspace = agents_root.join(&id);
    fs::create_dir_all(&workspace).map_err(|e| e.to_string())?;
    let character = trimmed(&input.character);
    let tail = if character.is_empty() { String::new() } else { format!("\n{character}\n") };
    fs::write(workspace.join("IDENTITY.md"), format!("# {name}\n{job}\n{tail}")).map_err(|e| e.to_string())?;

    let workspace = workspace.to_string_lossy().into_owned();
    match agents {
        Value::Object(map) => {
            map.insert(id.clone(), serde_json::json!({ "workspace": workspace }));
        }
        Value::String(_) | Value::Number(_) | Value::Bool(_) => return Err(not_an_object()),
        // A property set on an array does not survive `JSON.stringify`.
        _ => {}
    }
    let mut text = String::new();
    pretty(&engine, 0, &mut text);
    text.push('\n');
    safe_write(&engine_file, &text, home, now_ms).map_err(|e| e.to_string())?;

    Ok(AgentRecord { id, name, job, workspace })
}
