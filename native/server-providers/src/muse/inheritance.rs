//! `mcp-inheritance.ts`: which global MCP servers a Topics session inherits,
//! and why the others are not there.

use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::{Map, Value};

use super::{js, ports::McpSettings, Env};

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ExclusionReason {
    Deny,
    Allowlist,
    ColdBoot,
}

#[derive(Debug, Clone, Serialize)]
pub struct Exclusion {
    pub name: String,
    pub reason: ExclusionReason,
    pub detail: &'static str,
}

#[derive(Debug, Clone, Serialize)]
pub struct Fleet {
    /// `None`: do not scope at all.
    pub servers: Option<Map<String, Value>>,
    pub excluded: Vec<Exclusion>,
    pub source: Option<String>,
}

/// A `stdio` server that downloads its package on every spawn (`npx -y`).
/// `Err` where Bun throws: a `command` that is not a string.
pub fn is_cold_boot_server(def: &Value) -> Result<bool, String> {
    if !def.is_object() && !def.is_array() {
        return Ok(false);
    }
    let kind = &def["type"];
    let set = |v: &Value| !matches!(v, Value::Null | Value::Bool(false)) && *v != "" && v.as_f64() != Some(0.0);
    if set(kind) && *kind != "stdio" {
        return Ok(false);
    }
    let command = match &def["command"] {
        Value::String(s) => s.as_str(),
        v if set(v) => return Err("d.command.split is not a function".into()),
        _ => "",
    };
    let command = command.rsplit('/').next().unwrap_or("");
    let args = def["args"].as_array();
    let downloads = matches!(command, "npx" | "bunx" | "pnpx") || (command == "npm" && args.is_some_and(|a| a.iter().any(|v| v == "exec")));
    Ok(downloads && args.is_some_and(|a| a.iter().map(js::string).any(|v| v == "-y" || v == "--yes")))
}

fn csv(env: &Env, name: &str) -> Vec<String> {
    env.get(name).map(String::as_str).unwrap_or("").split(',').map(js::trim).filter(|s| !s.is_empty()).map(String::from).collect()
}

/// The global config the fleet is read from.
pub fn config_path(env: &Env) -> Option<PathBuf> {
    match js::truthy(env, "TOPICS_MCP_CONFIG_FILE") {
        Some(path) => Some(PathBuf::from(path)),
        None => js::truthy(env, "HOME").map(|home| Path::new(home).join(".claude.json")),
    }
}

/// Definitions are copied verbatim, so they mount as the person configured them.
pub fn resolve(env: &Env, settings: &dyn McpSettings) -> Result<Fleet, String> {
    let path = config_path(env);
    let unscoped = |source: Option<String>| Fleet { servers: None, excluded: Vec::new(), source };
    let source = path.as_deref().map(topics_server_core::paths::text);
    if env.get("TOPICS_SESSION_MCP_INHERIT_ALL").map(String::as_str) == Some("1") {
        return Ok(unscoped(source));
    }
    let Some(path) = path else { return Ok(unscoped(None)) };
    // Unreadable: do not risk stripping tools.
    let Ok(bytes) = std::fs::read(path) else { return Ok(unscoped(source)) };
    let Ok(parsed) = serde_json::from_str::<Value>(&String::from_utf8_lossy(&bytes)) else { return Ok(unscoped(source)) };

    let allow = csv(env, "TOPICS_SESSION_MCP_ALLOW");
    let mut deny = csv(env, "TOPICS_SESSION_MCP_DENY");
    deny.push("chrome-devtools".into());
    deny.extend(settings.parked_mcp());
    let cold_boot_ok = env.get("TOPICS_SESSION_MCP_COLDBOOT_OK").map(String::as_str) == Some("1");

    let mut excluded = Vec::new();
    let mut servers = Map::new();
    for (name, def) in js::entries(&parsed["mcpServers"]) {
        // The host wires its own bridge; `topics-board` is the old board.
        if name == "topics" || name == "topics-board" {
            continue;
        }
        // The external gateway steps aside once the built-in one has something to mount.
        if name == "gateway" && settings.gateway_configured() {
            continue;
        }
        let refused = if !allow.is_empty() {
            (!allow.contains(&name)).then_some((ExclusionReason::Allowlist, "not in TOPICS_SESSION_MCP_ALLOW"))
        } else if deny.contains(&name) {
            Some((ExclusionReason::Deny, "in the exclusion list (TOPICS_SESSION_MCP_DENY)"))
        } else if !cold_boot_ok && is_cold_boot_server(&def)? {
            Some((ExclusionReason::ColdBoot, "restarts on every spawn and invalidates the prompt cache (TOPICS_SESSION_MCP_COLDBOOT_OK=1 keeps it)"))
        } else {
            None
        };
        match refused {
            Some((reason, detail)) => excluded.push(Exclusion { name, reason, detail }),
            None => {
                servers.insert(name, def);
            }
        }
    }
    Ok(Fleet { servers: Some(servers), excluded, source })
}
