//! The agents' tools as one inventory (`server/lib/agent-tools.ts`), from the
//! standard places plus the extra sources the person configured.

use std::path::Path;

use serde_json::{json, Map, Value};
use topics_server_prompt::agents::{filter_by_name, resolve_agent_tool_filter, AgentFilters};

use crate::js;

pub struct Inputs<'a> {
    pub home: &'a Path,
    pub project_dir: Option<&'a str>,
    /// `readAgentToolsSettings()`: `extraMcpFiles`, `extraSkillDirs`, `parkedMcp`, `agentFilters`.
    pub settings: &'a Value,
    /// `mcpFleetStatus()`.
    pub fleet: &'a Value,
    /// `detectAgents()`, as JSON.
    pub clis: &'a [Value],
    /// The always-on agents: `(id, name)`.
    pub agents: &'a [(String, String)],
    /// `mcpToolSpecs()`: `{ name, description, input_schema }`.
    pub tool_specs: &'a [Value],
    pub agent_id: Option<&'a str>,
}

fn measure(text: &str) -> u64 {
    (text.encode_utf16().count() as u64 + 2) / 4
}

fn label(path: &str, home: &str) -> String {
    match path.strip_prefix(home) {
        Some(rest) if rest.starts_with(std::path::is_separator) => format!("~{}", rest.replace(std::path::MAIN_SEPARATOR, "/")),
        _ => path.to_string(),
    }
}

fn expand(path: &str, home: &str) -> String {
    if path == "~" {
        home.to_string()
    } else if let Some(rest) = path.strip_prefix("~/") {
        Path::new(home).join(rest).to_string_lossy().into_owned()
    } else {
        path.to_string()
    }
}

/// `mcpServers` of a config file; `None` when it cannot be read or parsed.
fn read_mcp_file(path: &str) -> Option<Map<String, Value>> {
    let parsed: Value = serde_json::from_str(&String::from_utf8_lossy(&std::fs::read(path).ok()?)).ok()?;
    Some(parsed.get("mcpServers").and_then(Value::as_object).cloned().unwrap_or_default())
}

/// Only `name` and `description` of the frontmatter.
fn skill_header(text: &str) -> (Option<String>, Option<String>) {
    let Some(block) = regex::Regex::new(r"^---\r?\n([\s\S]*?)\r?\n---").ok().and_then(|r| r.captures(text).map(|c| c[1].to_string())) else { return (None, None) };
    let lines: Vec<&str> = block.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    let scalar = regex::Regex::new(r"^[|>][+-]?\d*$").ok();
    let pick = |key: &str| {
        let prefix = format!("{key}:");
        let at = lines.iter().position(|l| l.starts_with(&prefix))?;
        let value = js::trim(&lines[at][prefix.len()..]);
        if scalar.as_ref().is_some_and(|r| r.is_match(value)) {
            let body: Vec<&str> = lines[at + 1..]
                .iter()
                .take_while(|l| js::trim(l).is_empty() || l.starts_with(char::is_whitespace))
                .map(|l| js::trim(l))
                .filter(|l| !l.is_empty())
                .collect();
            return Some(body.join(" "));
        }
        let value = value.strip_prefix(['"', '\'']).unwrap_or(value);
        Some(value.strip_suffix(['"', '\'']).unwrap_or(value).to_string())
    };
    (pick("name"), pick("description"))
}

fn read_skills(dir: &str, source: &str) -> Vec<Value> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut names: Vec<String> = entries.filter_map(|e| e.ok()?.file_name().into_string().ok()).collect();
    names.sort();
    let mut out = Vec::new();
    for entry in names {
        let file = Path::new(dir).join(&entry).join("SKILL.md");
        if !file.is_file() {
            continue;
        }
        let Ok(bytes) = std::fs::read(&file) else { continue };
        let text = String::from_utf8_lossy(&bytes);
        let (name, description) = skill_header(&text);
        out.push(json!({ "name": name.filter(|n| !n.is_empty()).unwrap_or(entry), "description": description.unwrap_or_default(), "source": source, "tokens": measure(&text) }));
    }
    out
}

fn strings<'a>(settings: &'a Value, key: &str) -> impl Iterator<Item = &'a str> {
    settings.get(key).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str)
}

pub fn build(inputs: &Inputs) -> Value {
    let home = inputs.home.to_string_lossy().into_owned();
    let settings = inputs.settings;
    let filters: AgentFilters = settings.get("agentFilters").and_then(|f| serde_json::from_value(f.clone()).ok()).unwrap_or_default();
    let users_of = |name: &str| -> Vec<String> {
        inputs
            .agents
            .iter()
            .filter(|(id, _)| filters.get(id).is_none_or(|f| f.mode == Default::default() || f.servers.iter().any(|s| s == name)))
            .map(|(id, _)| id.clone())
            .collect()
    };
    let mut sources = Vec::new();
    let mut mcp: Vec<(String, Value)> = Vec::new();
    let source = inputs.fleet.get("source").and_then(Value::as_str);
    let global = source.filter(|s| !s.is_empty()).map_or_else(|| "~/.claude.json".to_string(), |s| label(s, &home));
    for server in inputs.fleet.get("servers").and_then(Value::as_array).into_iter().flatten() {
        let name = server.get("name").and_then(Value::as_str).unwrap_or("").to_string();
        let parked_by_user = strings(settings, "parkedMcp").any(|p| p == name);
        let state = server.get("state").and_then(Value::as_str).unwrap_or("");
        let tools: Vec<&str> = server.get("tools").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
        let tokens = (state == "ready").then(|| {
            tools
                .iter()
                .filter_map(|tool| inputs.tool_specs.iter().rev().find(|s| s.get("name").and_then(Value::as_str) == Some(tool)))
                .map(|s| {
                    let text = |k: &str| s.get(k).and_then(Value::as_str).unwrap_or("");
                    measure(&format!("{}{}{}", text("name"), text("description"), js::stringify(s.get("input_schema").unwrap_or(&Value::Null))))
                })
                .sum::<u64>()
        });
        let mut row = Map::new();
        row.insert("name".into(), json!(name));
        if let Some(transport) = server.get("transport") {
            row.insert("transport".into(), transport.clone());
        }
        row.insert("state".into(), json!(match state { "ready" => "active", "excluded" => "parked", other => other }));
        row.insert("toolCount".into(), json!(tools.len()));
        if parked_by_user {
            row.insert("reason".into(), json!("Parked from the Tools page."));
        } else if let Some(reason) = server.get("reason") {
            row.insert("reason".into(), reason.clone());
        }
        row.insert("source".into(), json!(global));
        row.insert("parkedByUser".into(), json!(parked_by_user));
        row.insert("agents".into(), json!(users_of(&name)));
        row.insert("tokens".into(), json!(tokens));
        match mcp.iter_mut().find(|(n, _)| *n == name) {
            Some(slot) => slot.1 = Value::Object(row),
            None => mcp.push((name, Value::Object(row))),
        }
    }
    sources.push(json!({ "kind": "mcp", "label": global, "found": source.is_some_and(|s| Path::new(s).exists()), "extra": false }));

    let mut files: Vec<(String, bool)> = Vec::new();
    let project = inputs.project_dir.filter(|p| !p.is_empty());
    if let Some(project) = project {
        files.push((Path::new(project).join(".mcp.json").to_string_lossy().into_owned(), false));
    }
    files.extend(strings(settings, "extraMcpFiles").map(|f| (expand(f, &home), true)));
    for (path, extra) in files {
        let servers = read_mcp_file(&path);
        sources.push(json!({ "kind": "mcp", "label": label(&path, &home), "found": servers.is_some(), "extra": extra }));
        for (name, def) in servers.unwrap_or_default() {
            if mcp.iter().any(|(n, _)| *n == name) {
                continue;
            }
            let http = def.get("type").and_then(Value::as_str) == Some("http") || js::truthy(def.get("url"));
            let row = json!({
                "name": name, "transport": if http { "http" } else { "stdio" }, "state": "parked", "toolCount": 0,
                "reason": "Defined here, but Topics does not mount this file.", "source": label(&path, &home),
                "parkedByUser": false, "agents": users_of(&name), "tokens": null,
            });
            mcp.push((name, row));
        }
    }

    let mut skill_dirs: Vec<(String, bool)> = [[".claude", "skills"], [".agents", "skills"]]
        .iter()
        .map(|p| (inputs.home.join(p[0]).join(p[1]).to_string_lossy().into_owned(), false))
        .collect();
    if let Some(project) = project {
        skill_dirs.push((Path::new(project).join(".claude").join("skills").to_string_lossy().into_owned(), false));
    }
    skill_dirs.extend(strings(settings, "extraSkillDirs").map(|d| (expand(d, &home), true)));
    let mut skills: Vec<Value> = Vec::new();
    for (path, extra) in skill_dirs {
        sources.push(json!({ "kind": "skills", "label": label(&path, &home), "found": Path::new(&path).exists(), "extra": extra }));
        for skill in read_skills(&path, &label(&path, &home)) {
            if !skills.iter().any(|s| s["name"] == skill["name"]) {
                skills.push(skill);
            }
        }
    }

    let pick = |c: &Value| {
        let mut out = Map::new();
        for key in ["id", "name", "installed", "path", "install"] {
            out.insert(key.into(), c.get(key).cloned().unwrap_or(Value::Null));
        }
        Value::Object(out)
    };
    let clis: Vec<Value> = inputs.clis.iter().map(pick).collect();
    let roster: Vec<Value> = inputs
        .agents
        .iter()
        .map(|(id, name)| {
            let filter = settings.get("agentFilters").and_then(|f| f.get(id)).cloned().unwrap_or_else(|| json!({ "mode": "all", "servers": [] }));
            json!({ "id": id, "name": name, "filter": filter })
        })
        .collect();
    let mcp: Vec<Value> = mcp.into_iter().map(|(_, v)| v).collect();
    let weight = json!({
        "alwaysOn": mcp.iter().filter_map(|m| m["tokens"].as_u64()).sum::<u64>(),
        "onDemand": skills.iter().filter_map(|s| s["tokens"].as_u64()).sum::<u64>(),
    });
    // Acting as one agent: the same items the turn may use.
    let filter = resolve_agent_tool_filter(inputs.agent_id, &filters);
    let name = |v: &Value| v["name"].as_str().unwrap_or("").to_string();
    let named = |list: Vec<Value>| -> Vec<Value> {
        let keyed: Vec<(String, Value)> = list.into_iter().map(|v| (name(&v), v)).collect();
        filter_by_name(&filter, keyed, |k| &k.0).into_iter().map(|k| k.1).collect()
    };
    json!({ "mcp": named(mcp), "skills": named(skills), "clis": clis, "sources": sources, "agents": roster, "tokenWeight": weight })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_parked_server_and_an_extra_file_are_listed_and_filtered_for_an_agent() {
        let dir = std::env::temp_dir().join(format!("mcp-inventory-{}", std::process::id()));
        std::fs::create_dir_all(dir.join(".claude/skills/one")).unwrap();
        std::fs::write(dir.join(".claude/skills/one/SKILL.md"), "---\nname: one\ndescription: >\n  first line\n  second\n---\nbody\n").unwrap();
        std::fs::write(dir.join("extra.json"), r#"{"mcpServers":{"far":{"url":"http://x"}}}"#).unwrap();
        let settings = json!({ "extraMcpFiles": ["~/extra.json"], "extraSkillDirs": [], "parkedMcp": ["near"], "agentFilters": { "a": { "mode": "selected", "servers": ["far"] } } });
        let fleet = json!({ "source": null, "servers": [{ "name": "near", "transport": "stdio", "state": "ready", "tools": ["mcp__near__t"] }] });
        let agents = [("a".to_string(), "A".to_string())];
        let inputs = Inputs { home: &dir, project_dir: None, settings: &settings, fleet: &fleet, clis: &[], agents: &agents, tool_specs: &[], agent_id: None };
        let all = build(&inputs);
        assert_eq!(all["mcp"].as_array().unwrap().len(), 2);
        assert_eq!(all["mcp"][0]["reason"], "Parked from the Tools page.");
        assert_eq!(all["mcp"][0]["agents"], json!([]));
        assert_eq!(all["mcp"][1]["source"], "~/extra.json");
        assert_eq!(all["skills"][0]["description"], "first line second");
        let one = build(&Inputs { agent_id: Some("a"), ..inputs });
        assert_eq!(one["mcp"].as_array().unwrap().len(), 1);
        assert_eq!(one["skills"], json!([]));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
