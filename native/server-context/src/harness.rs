//! `server/routes/harness-startup.ts`: the startup of a Claude Code session and
//! the switches written into the user settings.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use serde_json::{json, Map, Value};

use crate::json_edit::{self, Shape};
use crate::startup::{self, Startup, Transcript, RECORDED_SINCE};
use crate::{fail, js, ok, Host, Reply, Request, State};

const RECENT_SESSIONS: usize = 10;
const SCAN_LIMIT: usize = 50;
const SKILL_STATES: [&str; 3] = ["on", "name-only", "user-invocable-only"];

/// Measures by transcript, valid while the file's time is unchanged.
#[derive(Default)]
pub struct StartupCache(Mutex<HashMap<PathBuf, (SystemTime, Option<Startup>)>>);

impl StartupCache {
    fn measured(&self, file: &Transcript, touched: &mut HashSet<PathBuf>) -> Option<Startup> {
        touched.insert(file.path.clone());
        let lock = || self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((modified, startup)) = lock().get(&file.path) {
            if *modified == file.modified {
                return startup.clone();
            }
        }
        let startup = startup::read_lines(&file.path)
            .ok()
            .and_then(|lines| startup::measure(&lines, &file.session));
        lock().insert(file.path.clone(), (file.modified, startup.clone()));
        startup
    }
}

/// `text` is `None` without a file, `parsed` is `None` when it is not JSON.
pub struct Settings {
    pub text: Option<String>,
    pub parsed: Option<Value>,
}

pub fn read_settings(file: &Path) -> std::io::Result<Settings> {
    if !file.exists() {
        return Ok(Settings {
            text: None,
            parsed: Some(json!({})),
        });
    }
    let text = String::from_utf8_lossy(&std::fs::read(file)?).into_owned();
    let parsed = serde_json::from_str(&text).ok();
    Ok(Settings { text: Some(text), parsed })
}

fn is_object(parsed: &Option<Value>) -> bool {
    parsed.as_ref().is_some_and(Value::is_object)
}

/// The deny rules and skill states the page shows.
pub fn settings_of(parsed: &Option<Value>) -> Value {
    let null = Value::Null;
    let s = parsed.as_ref().unwrap_or(&null);
    let deny: Vec<&str> = s["permissions"]["deny"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let overrides: Map<String, Value> = s["skillOverrides"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(_, v)| v.is_string())
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    json!({ "deny": deny, "skillOverrides": overrides })
}

enum Switch {
    Deny(String, bool),
    Skill(String, String),
}

/// `/^mcp__[\w.-]+(__[\w.-]+)?$|^[A-Z][A-Za-z]+$/`.
fn deny_rule(rule: &str) -> bool {
    let word = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-');
    let server = rule
        .strip_prefix("mcp__")
        .is_some_and(|rest| !rest.is_empty() && rest.chars().all(word));
    let tool = rule.len() >= 2 && rule.starts_with(|c: char| c.is_ascii_uppercase()) && rule.chars().all(|c| c.is_ascii_alphabetic());
    server || tool
}

fn skill_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
}

fn parse_switch(body: &Value) -> Result<Switch, String> {
    if let Some(deny) = body.get("deny") {
        let Some(rule) = deny.as_str().filter(|r| deny_rule(r)) else {
            return Err("deny must be mcp__<server>[__<tool>] or a tool name".into());
        };
        let Some(on) = body["on"].as_bool() else {
            return Err("on must be true or false".into());
        };
        return Ok(Switch::Deny(rule.into(), on));
    }
    if let Some(skill) = body.get("skill") {
        let Some(skill) = skill.as_str().filter(|s| skill_name(s)) else {
            return Err("skill must be a skill name".into());
        };
        let Some(state) = body["state"].as_str().filter(|s| SKILL_STATES.contains(s)) else {
            return Err(format!("state must be one of {}", SKILL_STATES.join(", ")));
        };
        return Ok(Switch::Skill(skill.into(), state.into()));
    }
    Err("expected { deny, on } or { skill, state }".into())
}

fn apply(text: &str, switch: &Switch) -> Result<String, Shape> {
    match switch {
        Switch::Deny(rule, true) => json_edit::array_remove(text, &["permissions", "deny"], rule),
        Switch::Deny(rule, false) => json_edit::array_add(text, &["permissions", "deny"], rule),
        Switch::Skill(skill, state) if state == "on" => json_edit::delete(text, &["skillOverrides", skill]),
        Switch::Skill(skill, state) => json_edit::set(text, &["skillOverrides", skill], json!(state)),
    }
}

/// Writes a new file with the mode of the settings it comes from.
fn write_with_mode(path: &Path, text: &str, like: Option<&Path>) -> std::io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mode = match like {
            Some(like) => std::fs::metadata(like)?.permissions().mode() & 0o777,
            None => 0o644,
        };
        options.mode(mode);
    }
    #[cfg(not(unix))]
    let _ = like;
    std::io::Write::write_all(&mut options.open(path)?, text.as_bytes())
}

/// Reads the settings now, keeps a copy of those bytes, edits one entry, replaces
/// the file atomically.
fn switch_setting(home: &Path, switch: &Switch) -> std::io::Result<Reply> {
    let file = home.join("settings.json");
    let current = read_settings(&file)?;
    if !is_object(&current.parsed) {
        return Ok(fail(409, "settings.json is not a valid JSON object: not written"));
    }
    let text = current.text.clone().unwrap_or_else(|| "{}\n".into());
    let next = match apply(&text, switch) {
        Ok(next) => next,
        Err(Shape(message)) => return Ok(fail(409, format!("settings.json: {message}: not written"))),
    };
    if next == text {
        return Ok(ok(
            json!({ "ok": true, "changed": false, "backup": null, "settings": settings_of(&current.parsed) }),
        ));
    }
    // Through a symlinked settings file to its target, never over the link.
    let target = if current.text.is_none() {
        file
    } else {
        std::fs::canonicalize(file)?
    };
    let mut backup = None;
    if current.text.is_some() {
        let dir = home.join("backups").join("topics-harness");
        std::fs::create_dir_all(&dir)?;
        let stamp = js::iso(js::now_ms()).replace([':', '.'], "-");
        let mut copy = dir.join(format!("settings.json.{stamp}.bak"));
        let mut n = 1;
        while copy.exists() {
            copy = dir.join(format!("settings.json.{stamp}-{n}.bak"));
            n += 1;
        }
        write_with_mode(&copy, &text, Some(&target))?;
        backup = Some(copy.to_string_lossy().into_owned());
    }
    if let Some(dir) = target.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut tmp = target.as_os_str().to_owned();
    tmp.push(format!(".topics-{}-{}.tmp", std::process::id(), js::now_ms()));
    let tmp = PathBuf::from(tmp);
    write_with_mode(&tmp, &next, current.text.is_some().then_some(target.as_path()))?;
    std::fs::rename(&tmp, &target)?;
    let settings = settings_of(&serde_json::from_str(&next).ok());
    Ok(ok(json!({ "ok": true, "changed": true, "backup": backup, "settings": settings })))
}

fn startup_response(cache: &StartupCache, home: &Path, session: Option<&str>) -> std::io::Result<Reply> {
    let files = startup::transcripts(&home.join("projects"));
    let mut touched = HashSet::new();
    let mut recent: Vec<Value> = Vec::new();
    let mut names = Map::new();
    let mut latest: Option<Startup> = None;
    // Newest first: a name learned from a newer session is kept.
    let learn = |names: &mut Map<String, Value>, s: &Startup| {
        for (id, name) in s.body["serverNames"].as_object().into_iter().flatten() {
            names.entry(id.clone()).or_insert_with(|| name.clone());
        }
    };
    for file in files.iter().take(SCAN_LIMIT) {
        if recent.len() >= RECENT_SESSIONS {
            break;
        }
        // One session under two project folders (a symlinked path): listed once.
        if recent.iter().any(|r| r["session"] == json!(file.session)) {
            continue;
        }
        let Some(s) = cache.measured(file, &mut touched) else { continue };
        learn(&mut names, &s);
        let b = &s.body;
        recent.push(json!({ "session": b["session"], "at": b["at"], "total": b["total"], "estimated": b["estimated"], "cwd": b["cwd"] }));
        latest.get_or_insert(s);
    }
    if let Some(session) = session.filter(|s| !s.is_empty()) {
        let Some(file) = files.iter().find(|f| f.session == session) else {
            return Ok(fail(404, "unknown session"));
        };
        latest = cache.measured(file, &mut touched);
        if let Some(s) = &latest {
            learn(&mut names, s);
        }
    }
    cache
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|path, _| touched.contains(path));
    let settings = read_settings(&home.join("settings.json"))?;
    Ok(ok(json!({
        "harness": "claude-code",
        "latest": latest.map(|s| s.body),
        "recent": recent,
        "settings": settings_of(&settings.parsed),
        "settingsInvalid": !is_object(&settings.parsed),
        "serverNames": names,
        "recordedSince": RECORDED_SINCE,
        "switchable": true,
    })))
}

pub fn handle<H: Host>(state: &State, host: &H, req: &Request) -> Option<Reply> {
    let home = &host.paths().claude_home;
    let broken = |e: std::io::Error| fail(500, e.to_string());
    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/api/harness-startup") => {
            let session = req.param("session");
            // `/^[\w-]+$/`.
            let valid = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
            if session.as_deref().is_some_and(|s| !valid(s)) {
                return Some(fail(400, "invalid session id"));
            }
            match req.param("harness").as_deref().unwrap_or("claude-code") {
                "claude-code" => Some(startup_response(&state.startups, home, session.as_deref()).unwrap_or_else(broken)),
                other @ ("topics" | "codex" | "jcode") => Some(crate::harnesses::response(host, other, session.as_deref())),
                _ => Some(fail(400, "unknown harness")),
            }
        }
        ("POST", "/api/harness-startup/switch") => {
            // The user settings decide what every session may do: only the owner changes them.
            if req.guest {
                return Some(fail(403, "guest_forbidden"));
            }
            let Some(body) = req.json() else {
                return Some(fail(400, "invalid JSON body"));
            };
            Some(match parse_switch(&body) {
                Err(refusal) => fail(400, refusal),
                Ok(switch) => {
                    let _lock = state.settings_writes.lock().unwrap_or_else(|e| e.into_inner());
                    switch_setting(home, &switch).unwrap_or_else(broken)
                }
            })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rules_accepted() {
        for good in ["WebFetch", "mcp__srv", "mcp__srv__tool.x", "Bash"] {
            assert!(deny_rule(good), "{good}");
        }
        for bad in ["bash", "B", "mcp__", "Read(x)"] {
            assert!(!deny_rule(bad), "{bad}");
        }
    }
}
