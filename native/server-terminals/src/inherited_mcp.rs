//! Which global MCP servers a session inherits, and why the others are not
//! there (`server/providers/mcp-inheritance.ts`, the part a screen shows).

use std::path::Path;

use serde_json::{json, Map, Value};

use crate::environment::{entries, home, join, read_json, truncate};
use crate::Host;

/// chrome-devtools spawns a real Chrome per session: denied unless asked for.
const DEFAULT_DENY: &str = "chrome-devtools";

fn csv(host: &Host, name: &str) -> Vec<String> {
    host.var(name).unwrap_or_default().split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()
}

/// `resolveAppDataDir`: where the app's own small settings files are.
fn app_data_dir(host: &Host) -> Option<String> {
    host.var("APP_DATA_DIR")
        .or_else(|| host.var("TOPICS_HOME"))
        .or_else(|| home(host).map(|home| join(&home, &[".topics"])))
        .filter(|dir| Path::new(dir).is_absolute())
}

/// The servers parked from the Tools page (`agent-tools.json`).
fn parked(data: &str) -> Option<Vec<String>> {
    let file = read_json(Path::new(&join(data, &["agent-tools.json"]))).ok()?.unwrap_or(Value::Null);
    Some(file["parkedMcp"].as_array().into_iter().flatten().filter_map(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect())
}

/// The built-in gateway has something to mount (`mcp-gateway.json`).
fn gateway_configured(data: &str) -> Option<bool> {
    let file = read_json(Path::new(&join(data, &["mcp-gateway.json"]))).ok()?.unwrap_or(Value::Null);
    let child = file["children"].as_array().into_iter().flatten().any(|c| c["name"].as_str().is_some_and(|n| !n.is_empty()));
    let dir = |key: &str| file[key].as_str().is_some_and(|s| !s.is_empty());
    Some(child || dir("skillsDir") || dir("distilledDir"))
}

/// Restarts on every spawn: `npx -y`, `bunx`, `npm exec --yes`.
fn cold_boot(def: &Value) -> Option<bool> {
    let Value::Object(def) = def else { return Some(false) };
    match def.get("type") {
        None | Some(Value::Null | Value::Bool(false)) => {}
        Some(Value::String(kind)) if kind.is_empty() || kind == "stdio" => {}
        Some(_) => return Some(false),
    }
    let command = match def.get("command") {
        Some(Value::String(command)) => command.rsplit('/').next().unwrap_or(""),
        None | Some(Value::Null) => "",
        // Bun throws on a command that is not a string.
        Some(_) => return None,
    };
    let args = def.get("args").and_then(Value::as_array);
    let has = |wanted: &str| args.is_some_and(|a| a.iter().any(|v| v == wanted));
    let runner = matches!(command, "npx" | "bunx" | "pnpx") || (command == "npm" && has("exec"));
    Some(runner && (has("-y") || has("--yes")))
}

struct Fleet {
    /// `None`: nothing was scoped, the CLI stays additive.
    servers: Option<Vec<(String, Value)>>,
    excluded: Vec<(String, &'static str)>,
    source: Option<String>,
}

fn resolve(host: &Host) -> Option<Fleet> {
    let path = host.var("TOPICS_MCP_CONFIG_FILE").or_else(|| home(host).map(|home| join(&home, &[".claude.json"])));
    let unscoped = |source| Some(Fleet { servers: None, excluded: Vec::new(), source });
    if host.var("TOPICS_SESSION_MCP_INHERIT_ALL").as_deref() == Some("1") {
        return unscoped(path);
    }
    let Some(path) = path else { return unscoped(None) };
    // A relative override is read from Bun's folder.
    let file = host.cwd.join(&path);
    let Some(parsed) = read_json(&file).ok()? else { return unscoped(Some(path)) };
    let global: Map<String, Value> = match &parsed["mcpServers"] {
        Value::Object(servers) => servers.clone(),
        Value::Null | Value::Bool(false) => Map::new(),
        _ => return None,
    };
    let data = app_data_dir(host)?;
    let allow = csv(host, "TOPICS_SESSION_MCP_ALLOW");
    let mut deny = csv(host, "TOPICS_SESSION_MCP_DENY");
    deny.push(DEFAULT_DENY.into());
    deny.extend(parked(&data)?);
    let keep_cold = host.var("TOPICS_SESSION_MCP_COLDBOOT_OK").as_deref() == Some("1");
    let (mut servers, mut excluded) = (Vec::new(), Vec::new());
    for (name, def) in entries(&global) {
        if name == "topics" || name == "topics-board" || (name == "gateway" && gateway_configured(&data)?) {
            continue;
        }
        if !allow.is_empty() {
            if allow.contains(name) {
                servers.push((name.clone(), def.clone()));
            } else {
                excluded.push((name.clone(), "not in TOPICS_SESSION_MCP_ALLOW"));
            }
        } else if deny.contains(name) {
            excluded.push((name.clone(), "in the exclusion list (TOPICS_SESSION_MCP_DENY)"));
        } else if !keep_cold && cold_boot(def)? {
            excluded.push((name.clone(), "restarts on every spawn and invalidates the prompt cache (TOPICS_SESSION_MCP_COLDBOOT_OK=1 keeps it)"));
        } else {
            servers.push((name.clone(), def.clone()));
        }
    }
    Some(Fleet { servers: Some(servers), excluded, source: Some(path) })
}

fn transport(def: &Value) -> Option<&'static str> {
    match def["type"].as_str() {
        Some("http" | "sse") => Some("http"),
        Some("stdio") => Some("stdio"),
        _ if def["url"].is_string() => Some("http"),
        _ if def["command"].is_string() => Some("stdio"),
        _ => None,
    }
}

fn secret_key(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    ["token", "key", "secret", "password", "passwd", "auth", "credential"].iter().any(|word| key.contains(word))
}

/// How the server starts, in one printable line, with the secrets masked.
fn detail(def: &Value) -> Option<Value> {
    if let Some(url) = def["url"].as_str() {
        let masked = match url.split_once('?') {
            Some((before, _)) => format!("{before}?***"),
            None => url.to_string(),
        };
        return Some(json!(truncate(&masked)?));
    }
    let Some(command) = def["command"].as_str() else { return Some(Value::Null) };
    let mut line = vec![command.to_string()];
    for arg in def["args"].as_array().into_iter().flatten() {
        // `String(a)` of an object or a number is Bun's to spell.
        let arg = arg.as_str()?;
        line.push(match arg.split_once('=') {
            Some((key, _)) if !key.is_empty() && secret_key(key) => format!("{key}=***"),
            _ => arg.to_string(),
        });
    }
    Some(json!(truncate(&line.join(" "))?))
}

fn server(name: &str, transport: Option<&str>, state: &str, origin: &str, detail: Value) -> Value {
    json!({ "name": name, "transport": transport, "state": state, "origin": origin, "detail": detail })
}

fn with_reason(mut server: Value, reason: &str) -> Value {
    server["reason"] = json!(reason);
    server
}

/// The `mcp` object of the answer. A 'bridge-only' policy leaves the bridge alone.
pub(crate) fn collect(host: &Host, policy: Option<&str>) -> Option<Value> {
    let bridge_only = policy == Some("bridge-only");
    let fleet = resolve(host)?;
    let bridge = if bridge_only { "topics bridge (dispatch tool profile)" } else { "topics bridge" };
    let mut out = vec![server("topics", Some("stdio"), "mounted", "bridge", json!(bridge))];
    for (name, def) in fleet.servers.iter().flatten() {
        out.push(if bridge_only {
            with_reason(server(name, None, "excluded", "inherited", Value::Null), "this session is scoped to the topics bridge (mcp_policy=bridge-only)")
        } else {
            // Bun throws on a definition that is not an object.
            if def.is_null() {
                return None;
            }
            server(name, transport(def), "mounted", "inherited", detail(def)?)
        });
    }
    for (name, why) in &fleet.excluded {
        out.push(with_reason(server(name, None, "excluded", "inherited", Value::Null), why));
    }
    Some(json!({
        "policy": if bridge_only { "bridge-only" } else { "inherit" },
        "strict": bridge_only || fleet.servers.is_some(),
        "source": fleet.source,
        "servers": out,
    }))
}

/// What a session is launched with: the servers to scope it to (`None`: no
/// scoping) and the ones left out. `None`: the settings could not be read.
#[allow(clippy::type_complexity)]
pub(crate) fn scoped(host: &Host) -> Option<(Option<Vec<(String, Value)>>, Vec<(String, &'static str)>)> {
    resolve(host).map(|fleet| (fleet.servers, fleet.excluded))
}
