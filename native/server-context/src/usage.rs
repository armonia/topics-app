//! `server/context/tool-usage.ts` and `GET /api/tool-sources`: which tool sources
//! the recorded sessions of the last 30 days called (CTX-TOOLS-01).

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, SystemTime};

use regex::Regex;
use serde_json::{json, Map, Value};

use crate::startup::{self, Startup, Transcript};
use crate::{harness, js, ok, Host, Reply};

const WINDOW_DAYS: u64 = 30;
/// Files read per round: the scan never holds the machine for long.
const PER_ROUND: usize = 15;
const DEFERRED_CHARS_PER_TOKEN: f64 = 2.05;
const GATEWAY_TIMEOUT: Duration = Duration::from_millis(1500);
const SKILL_STATES: [&str; 3] = ["on", "name-only", "user-invocable-only"];

struct FileUsage {
    size: u64,
    modified: SystemTime,
    names: Vec<String>,
}

#[derive(Default)]
struct Index {
    files: HashMap<PathBuf, FileUsage>,
    listing: Vec<(Transcript, u64)>,
}

/// What the background scan has read so far; a request only reads this.
#[derive(Default)]
pub struct ToolUsage {
    index: Mutex<Index>,
    /// The newest measured startup, kept while its transcript does not change.
    weights: Mutex<Option<(PathBuf, SystemTime, Option<Startup>)>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// The tool names a transcript called, `Skill:<name>` for a skill.
fn read_usage(path: &Path) -> std::io::Result<Vec<String>> {
    static COMMAND: OnceLock<Option<Regex>> = OnceLock::new();
    let command = COMMAND.get_or_init(|| Regex::new(r"<command-name>\s*/?([\w.:-]+)\s*</command-name>").ok()).as_ref();
    let mut reader = BufReader::with_capacity(64 * 1024, File::open(path)?);
    let (mut names, mut seen, mut bytes) = (Vec::new(), HashSet::new(), Vec::new());
    let mut add = |name: String| {
        if seen.insert(name.clone()) {
            names.push(name);
        }
    };
    loop {
        bytes.clear();
        if reader.read_until(b'\n', &mut bytes)? == 0 {
            return Ok(names);
        }
        let line = String::from_utf8_lossy(&bytes);
        if line.contains("\"tool_use\"") {
            let Ok(parsed) = serde_json::from_str::<Value>(&line) else { continue };
            for block in parsed["message"]["content"].as_array().into_iter().flatten() {
                let Some(name) = block["name"].as_str().filter(|_| block["type"] == "tool_use") else { continue };
                add(name.to_string());
                if let Some(skill) = block["input"]["skill"].as_str().filter(|_| name == "Skill") {
                    add(format!("Skill:{skill}"));
                }
            }
        } else if line.contains("<command-name>") {
            let plain = line.replace("\\\"", "\"");
            if let Some(m) = command.and_then(|re| re.captures(&plain)).and_then(|c| c.get(1)) {
                add(format!("Skill:{}", m.as_str()));
            }
        }
    }
}

/// The source keys one tool name counts for.
fn source_keys(name: &str, gateways: &HashSet<String>) -> Vec<String> {
    if let Some(skill) = name.strip_prefix("Skill:") {
        return vec![format!("skill:{skill}")];
    }
    let Some(server) = startup::mcp_server(name) else { return vec![format!("builtin:{name}")] };
    let mut keys = vec![format!("server:{server}")];
    if gateways.contains(server) {
        let child = name.get(format!("mcp__{server}__").len()..).and_then(|rest| rest.split("__").next());
        if let Some(child) = child.filter(|c| !c.is_empty() && name.split("__").count() > 3) {
            keys.push(format!("child:{server}/{child}"));
        }
    }
    keys
}

fn in_window(modified: SystemTime) -> bool {
    SystemTime::now().duration_since(modified).is_ok_and(|age| age <= Duration::from_secs(WINDOW_DAYS * 86_400)) || modified > SystemTime::now()
}

impl ToolUsage {
    /// One round: relists the folder and reads at most [`PER_ROUND`] new or
    /// changed files, newest first.
    pub fn scan_round(&self, claude_home: &Path) {
        let listing: Vec<(Transcript, u64)> = startup::transcripts(&claude_home.join("projects"))
            .into_iter()
            .map(|t| {
                let size = std::fs::metadata(&t.path).map(|m| m.len()).unwrap_or(0);
                (t, size)
            })
            .collect();
        let todo: Vec<(PathBuf, u64, SystemTime)> = {
            let index = lock(&self.index);
            listing
                .iter()
                .filter(|(t, size)| in_window(t.modified) && index.files.get(&t.path).is_none_or(|f| f.modified != t.modified || f.size != *size))
                .take(PER_ROUND)
                .map(|(t, size)| (t.path.clone(), *size, t.modified))
                .collect()
        };
        // A file gone or unreadable is retried on the next round, while listed.
        let read: Vec<(PathBuf, FileUsage)> =
            todo.into_iter().filter_map(|(path, size, modified)| Some((path.clone(), FileUsage { size, modified, names: read_usage(&path).ok()? }))).collect();
        let mut index = lock(&self.index);
        index.files.extend(read);
        let listed: HashSet<PathBuf> = listing.iter().map(|(t, _)| t.path.clone()).collect();
        index.files.retain(|path, _| listed.contains(path));
        index.listing = listing;
    }

    /// `(sessions, sessions per source key, files not scanned yet)`, from the cache.
    fn summary(&self, gateways: &HashSet<String>) -> (usize, HashMap<String, u64>, usize) {
        let index = lock(&self.index);
        let (mut seen, mut counts, mut pending) = (HashSet::new(), HashMap::new(), 0);
        for (t, size) in index.listing.iter().filter(|(t, _)| in_window(t.modified)) {
            if !seen.insert(t.session.as_str()) {
                continue;
            }
            let hit = index.files.get(&t.path);
            if hit.is_none_or(|f| f.modified != t.modified || f.size != *size) {
                pending += 1;
            }
            let Some(hit) = hit else { continue };
            let keys: HashSet<String> = hit.names.iter().flat_map(|n| source_keys(n, gateways)).collect();
            for key in keys {
                *counts.entry(key).or_insert(0) += 1;
            }
        }
        (seen.len(), counts, pending)
    }

    fn measured_startup(&self) -> Option<Startup> {
        let newest: Vec<(PathBuf, SystemTime, String)> =
            lock(&self.index).listing.iter().take(10).map(|(t, _)| (t.path.clone(), t.modified, t.session.clone())).collect();
        let mut weights = lock(&self.weights);
        for (path, modified, session) in newest {
            if let Some((p, m, startup)) = weights.as_ref() {
                if *p == path && *m == modified {
                    match startup {
                        Some(s) => return Some(s.clone()),
                        None => continue,
                    }
                }
            }
            if let Some(startup) = startup::read_lines(&path).ok().and_then(|lines| startup::measure(&lines, &session)) {
                *weights = Some((path, modified, Some(startup.clone())));
                return Some(startup);
            }
        }
        None
    }
}

struct Gateway {
    server: String,
    url: String,
    list_op: String,
}

fn word(name: &str) -> bool {
    !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// `tool-sources.json` of the app data folder: the gateways and the catalog file.
fn config(app_data_dir: &Path) -> (Vec<Gateway>, Option<String>) {
    let raw: Value = std::fs::read(app_data_dir.join("tool-sources.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null);
    let gateways = raw["gateways"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|g| {
            let text = |key: &str| g[key].as_str().unwrap_or("").to_string();
            let gw = Gateway { server: text("server"), url: text("url"), list_op: text("listOp") };
            let http = gw.url.starts_with("http://") || gw.url.starts_with("https://");
            (word(&gw.server) && http && !gw.list_op.is_empty() && !text("parkOp").is_empty() && !text("mountOp").is_empty()).then_some(gw)
        })
        .collect();
    (gateways, raw["catalogPath"].as_str().filter(|p| !p.is_empty()).map(str::to_string))
}

/// The children a gateway reports with their parked state; `None` when it does not answer.
fn children(gateway: &Gateway) -> Option<Vec<(String, bool)>> {
    let agent: ureq::Agent = ureq::Agent::config_builder().timeout_global(Some(GATEWAY_TIMEOUT)).build().into();
    let mut response = agent.post(&gateway.url).header("content-type", "application/json").send(json!({ "op": gateway.list_op }).to_string()).ok()?;
    let answer: Value = serde_json::from_str(&response.body_mut().read_to_string().ok()?).ok()?;
    Some(
        answer["children"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|c| Some((c["name"].as_str().filter(|n| word(n))?.to_string(), c["parked"] == true)))
            .collect(),
    )
}

/// `/^[0-9a-f]{8}-…-[0-9a-f]{12}$/i`.
fn opaque_id(name: &str) -> bool {
    name.len() == 36 && name.char_indices().all(|(i, c)| if matches!(i, 8 | 13 | 18 | 23) { c == '-' } else { c.is_ascii_hexdigit() })
}

/// `/^[A-Z][A-Za-z]+$/`.
fn core_tool(name: &str) -> bool {
    name.len() >= 2 && name.starts_with(|c: char| c.is_ascii_uppercase()) && name.chars().all(|c| c.is_ascii_alphabetic())
}

pub(crate) fn sources<H: Host>(usage: &ToolUsage, host: &H) -> std::io::Result<Reply> {
    let (gateways, catalog) = config(&host.paths().app_data_dir);
    let names: HashSet<String> = gateways.iter().map(|g| g.server.clone()).collect();
    let (sessions, counts, pending) = usage.summary(&names);
    let startup = usage.measured_startup();
    let settings = harness::read_settings(&host.paths().claude_home.join("settings.json"))?;
    let shown = harness::settings_of(&settings.parsed);
    let deny: Vec<&str> = shown["deny"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    let used = |id: &str| counts.get(id).copied().unwrap_or(0);
    let body = startup.as_ref().map(|s| &s.body);
    let layers = body.and_then(|b| b["layers"].as_array()).map(Vec::as_slice).unwrap_or_default();
    let mut sources: Vec<Value> = Vec::new();
    for layer in layers {
        let text = |v: &Value| v.as_str().unwrap_or("").to_string();
        let items = || layer["items"].as_array().into_iter().flatten();
        match layer["kind"].as_str() {
            Some("tool-server") => {
                let id = text(&layer["id"]);
                let server = id.get("tools:".len()..).unwrap_or("");
                // A gateway's children are rows of their own, below.
                if names.contains(server) {
                    continue;
                }
                let opaque = opaque_id(server);
                let lever = match opaque {
                    true => json!({ "type": "external" }),
                    false => json!({ "type": "deny", "rule": format!("mcp__{server}"), "on": !deny.contains(&format!("mcp__{server}").as_str()) }),
                };
                let id = format!("server:{server}");
                let sessions = used(&id);
                sources.push(json!({ "id": id, "kind": if opaque { "connector" } else { "server" }, "label": layer["label"], "tokens": layer["tokens"], "sessions": sessions, "lever": lever }));
            }
            Some("builtin-tools") => {
                for item in items() {
                    let name = text(&item["name"]);
                    let id = format!("builtin:{name}");
                    let mut source = json!({ "id": id, "kind": "builtin", "label": name, "tokens": item["tokens"], "sessions": used(&id) });
                    if core_tool(&name) {
                        source["lever"] = json!({ "type": "deny", "rule": name, "on": !deny.contains(&name.as_str()) });
                    }
                    sources.push(source);
                }
            }
            Some("skills") => {
                for item in items() {
                    let name = text(&item["name"]);
                    let id = format!("skill:{name}");
                    let state = match shown["skillOverrides"].get(&name).and_then(Value::as_str) {
                        None => Some("on"),
                        Some(v) => SKILL_STATES.iter().copied().find(|s| *s == v),
                    };
                    sources.push(json!({ "id": id, "kind": "skill", "label": name, "tokens": item["tokens"], "sessions": used(&id), "lever": { "type": "skill", "skill": name, "state": state } }));
                }
            }
            _ => {}
        }
    }
    // A denied tool or server is not in the measured session: it stays listed so it can be switched back on.
    for rule in &deny {
        let server = rule.strip_prefix("mcp__");
        let id = match server {
            Some(server) => format!("server:{server}"),
            None => format!("builtin:{rule}"),
        };
        let gateway = rule.get(5..).is_some_and(|rest| names.contains(rest));
        if rule.split("__").count() > 2 || sources.iter().any(|s| s["id"] == id.as_str()) || gateway || server.is_some_and(opaque_id) {
            continue;
        }
        sources.push(json!({ "id": id, "kind": if server.is_some() { "server" } else { "builtin" }, "label": server.unwrap_or(rule), "tokens": null, "sessions": used(&id), "lever": { "type": "deny", "rule": rule, "on": false } }));
    }
    for gw in &gateways {
        let live = children(gw);
        let mut measured: Vec<(String, f64)> = Vec::new();
        let prefix = format!("mcp__{}__", gw.server);
        for layer in layers.iter().filter(|l| l["id"] == format!("tools:{}", gw.server).as_str()) {
            for item in layer["items"].as_array().into_iter().flatten() {
                let parts: Vec<&str> = item["name"].as_str().and_then(|n| n.get(prefix.len()..)).unwrap_or("").split("__").collect();
                let Some(child) = parts.first().filter(|c| parts.len() > 1 && !c.is_empty()) else { continue };
                let tokens = item["tokens"].as_f64().unwrap_or(0.0);
                match measured.iter_mut().find(|(name, _)| name == child) {
                    Some(entry) => entry.1 += tokens,
                    None => measured.push((child.to_string(), tokens)),
                }
            }
        }
        let mut all: Vec<&str> = measured.iter().map(|(n, _)| n.as_str()).collect();
        for (name, _) in live.iter().flatten() {
            if !all.contains(&name.as_str()) {
                all.push(name);
            }
        }
        for child in all {
            let id = format!("child:{}/{child}", gw.server);
            let tokens = measured.iter().find(|(n, _)| n == child).map(|(_, t)| js::num(*t));
            let parked = live.as_ref().map(|l| l.iter().rev().find(|(n, _)| n == child).is_some_and(|(_, p)| *p));
            sources.push(json!({ "id": id, "kind": "gateway-child", "label": child, "gateway": gw.server, "tokens": tokens, "sessions": used(&id), "lever": { "type": "park", "gateway": gw.server, "child": child, "parked": parked } }));
        }
    }
    if let Some(path) = catalog {
        // An unreadable catalog is simply not listed.
        if let Ok(bytes) = std::fs::read(&path) {
            let label = path.split(['\\', '/']).rfind(|p| !p.is_empty()).unwrap_or(&path);
            let tokens = js::num(js::round(js::len(&String::from_utf8_lossy(&bytes)) as f64 / DEFERRED_CHARS_PER_TOKEN));
            sources.push(json!({ "id": "catalog", "kind": "catalog", "label": label, "tokens": tokens, "sessions": null, "lever": { "type": "on-request" }, "path": path }));
        }
    }
    sources.sort_by(|a, b| {
        let tokens = |v: &Value| v["tokens"].as_f64().unwrap_or(-1.0);
        tokens(b).total_cmp(&tokens(a)).then_with(|| js::cmp(a["label"].as_str().unwrap_or(""), b["label"].as_str().unwrap_or("")))
    });
    let mut response = Map::new();
    response.insert("windowDays".into(), WINDOW_DAYS.into());
    response.insert("sessionsTotal".into(), sessions.into());
    response.insert("scanPending".into(), pending.into());
    response.insert("measuredSession".into(), body.map(|b| b["session"].clone()).unwrap_or(Value::Null));
    response.insert("sources".into(), sources.into());
    response.insert("settingsInvalid".into(), (!settings.parsed.as_ref().is_some_and(Value::is_object)).into());
    Ok(ok(response.into()))
}

#[cfg(test)]
mod scan_tests {
    use super::*;

    #[test]
    fn a_round_reads_the_new_transcripts_and_forgets_the_gone_ones() {
        let home = std::env::temp_dir().join(format!("tool-scan-{}", std::process::id()));
        let folder = home.join("projects/-repo");
        std::fs::create_dir_all(&folder).unwrap();
        let line = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{}}]}}"#;
        std::fs::write(folder.join("s1.jsonl"), format!("{line}\n")).unwrap();
        let usage = ToolUsage::default();
        usage.scan_round(&home);
        assert_eq!(lock(&usage.index).files.values().map(|f| f.names.clone()).collect::<Vec<_>>(), [vec!["Bash".to_string()]]);
        std::fs::remove_file(folder.join("s1.jsonl")).unwrap();
        usage.scan_round(&home);
        assert!(lock(&usage.index).files.is_empty());
        let _ = std::fs::remove_dir_all(&home);
    }
}
