//! `GET /api/topics/:id/environment`: what a chat inherited
//! (`server/lib/session-environment.ts`). Reads settings files, spawns nothing.

use std::path::{Path, PathBuf};

use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Map, Value};

use crate::{inherited_mcp, slash_commands, Host, Reply};

/// Read at most this much of a settings file.
const MAX_FILE_BYTES: u64 = 512 * 1024;
/// How many command and skill files are opened for their description.
const MAX_DESCRIBED_COMMANDS: usize = 200;
/// In UTF-16 units, as Bun counts.
const MAX_DETAIL_CHARS: usize = 200;
/// `TOPICS_HOOK_EVENTS` of `scripts/lib/topics-hooks.ts`.
const TOPICS_HOOK_EVENTS: [&str; 7] = ["SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "Stop"];

/// `None` when the cut would split a surrogate pair: only Bun prints that.
pub(crate) fn truncate(text: &str) -> Option<String> {
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() <= MAX_DETAIL_CHARS {
        return Some(text.to_string());
    }
    Some(format!("{}\u{2026}", String::from_utf16(&units[..MAX_DETAIL_CHARS - 1]).ok()?))
}

/// `Object.entries`: array-index keys first and in number order, then as written.
pub(crate) fn entries(map: &Map<String, Value>) -> Vec<(&String, &Value)> {
    let index = |key: &str| key.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == key);
    let mut out: Vec<_> = map.iter().collect();
    out.sort_by_key(|(key, _)| index(key).map_or((1, 0), |n| (0, n)));
    out
}

/// A JSON file: `Ok(None)` when Bun reads nothing from it either, `Err` when the
/// two parsers could disagree (Bun takes lone surrogates and any depth).
pub(crate) fn read_json(path: &Path) -> Result<Option<Value>, ()> {
    let Ok(bytes) = std::fs::read(path) else { return Ok(None) };
    let text = String::from_utf8_lossy(&bytes);
    match serde_json::from_str(&text) {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.to_string().contains("surrogate") || error.to_string().contains("recursion") => Err(()),
        Err(_) => Ok(None),
    }
}

/// `path.join` of an absolute base, as this system writes paths.
pub(crate) fn join(base: &str, parts: &[&str]) -> String {
    join_on(cfg!(windows), base, parts)
}

fn join_on(windows: bool, base: &str, parts: &[&str]) -> String {
    let separators: &[char] = if windows { &['/', '\\'] } else { &['/'] };
    // What `..` cannot climb over: the disk, or the two bars of a shared folder.
    let (root, base) = match base.get(..2) {
        Some(drive) if windows && drive.ends_with(':') => (format!("{drive}\\"), &base[2..]),
        Some("\\\\" | "//") if windows => ("\\\\".to_string(), &base[2..]),
        _ if windows => ("\\".to_string(), base),
        _ => ("/".to_string(), base),
    };
    let mut out: Vec<&str> = Vec::new();
    for segment in base.split(separators).chain(parts.iter().flat_map(|p| p.split(separators))) {
        match segment {
            "" | "." => {}
            ".." => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    format!("{root}{}", out.join(if windows { "\\" } else { "/" }))
}

/// The person's folder: `HOME`, or on Windows the profile when `HOME` is not
/// there or is written the way of a Unix shell.
pub(crate) fn home(host: &Host) -> Option<String> {
    ["HOME", "USERPROFILE"].iter().filter_map(|name| host.var(name)).find(|dir| Path::new(dir).is_absolute())
}

fn hook(event: &str, matcher: Option<&str>, command: &str, source: &str, file: &str) -> Value {
    json!({ "event": event, "matcher": matcher, "command": command, "source": source, "file": file })
}

fn topics_hooks(dispatched: bool) -> Vec<Value> {
    let mut hooks: Vec<Value> = TOPICS_HOOK_EVENTS
        .iter()
        .map(|event| hook(event, None, "topics: report the session's phase and current tool to the app", "topics", "scripts/lib/topics-hooks.ts"))
        .collect();
    if dispatched {
        hooks.push(hook("PreToolUse", Some("Read"), "topics: refuse reading images and video into the context", "topics", "server/providers/claude/args.ts"));
    }
    hooks
}

fn collect_hooks(settings: &Value, source: &str, file: &str, out: &mut Vec<Value>) -> Option<()> {
    let events = match &settings["hooks"] {
        Value::Object(events) => events,
        // `Object.entries` of an array: not worth imitating.
        Value::Array(_) => return None,
        _ => return Some(()),
    };
    for (event, list) in entries(events) {
        for entry in list.as_array().into_iter().flatten() {
            let matcher = entry["matcher"].as_str().filter(|m| !m.is_empty());
            for one in entry["hooks"].as_array().into_iter().flatten() {
                if let Some(command) = one["command"].as_str() {
                    out.push(hook(event, matcher, &truncate(command)?, source, file));
                }
            }
        }
    }
    Some(())
}

fn collect_permissions(settings: &Value, source: &str, file: &str, rules: &mut Vec<Value>) -> Option<Option<String>> {
    let permissions = &settings["permissions"];
    for effect in ["allow", "deny", "ask"] {
        for rule in permissions[effect].as_array().into_iter().flatten() {
            if let Some(rule) = rule.as_str().filter(|r| !r.is_empty()) {
                rules.push(json!({ "effect": effect, "rule": truncate(rule)?, "source": source, "file": file }));
            }
        }
    }
    Some(permissions["defaultMode"].as_str().map(str::to_string))
}

/// The settings files the CLI reads, in the order that decides who wins.
pub(crate) fn settings_files(home: &str, cwd: &str) -> [(String, &'static str); 3] {
    [
        (join(home, &[".claude", "settings.json"]), "user"),
        (join(cwd, &[".claude", "settings.json"]), "project"),
        (join(cwd, &[".claude", "settings.local.json"]), "local"),
    ]
}

struct Session<'a> {
    cwd: &'a str,
    mcp_policy: Option<&'a str>,
    provider: Option<&'a str>,
    dispatched: bool,
}

fn resolve(host: &Host, home: &str, session: &Session) -> Option<Value> {
    let inherits = matches!(session.provider, None | Some("claude-code" | "claude-code-team"));
    let files = settings_files(home, session.cwd);
    let (mut hooks, mut rules, mut mode) = (Vec::new(), Vec::new(), None::<String>);
    if inherits {
        hooks = topics_hooks(session.dispatched);
        for (path, source) in &files {
            let small = std::fs::metadata(path).is_ok_and(|m| m.len() <= MAX_FILE_BYTES);
            let Some(settings) = (if small { read_json(Path::new(path)).ok()? } else { None }) else { continue };
            collect_hooks(&settings, source, path, &mut hooks)?;
            // Last file wins: local over project over user.
            if let Some(found) = collect_permissions(&settings, source, path, &mut rules)?.filter(|m| !m.is_empty()) {
                mode = Some(found);
            }
        }
    }
    let commands = if inherits { slash_commands::list(home, session.cwd, MAX_DESCRIBED_COMMANDS)? } else { Vec::new() };
    let mcp = if inherits {
        inherited_mcp::collect(host, session.mcp_policy)?
    } else {
        json!({ "policy": "inherit", "strict": false, "source": null, "servers": [] })
    };
    let settings_files: Vec<Value> = files.iter().map(|(path, source)| json!({ "path": path, "source": source, "exists": Path::new(path).exists() })).collect();
    Some(json!({
        "provider": session.provider,
        "inherits": inherits,
        "mcp": mcp,
        "hooks": hooks,
        "commands": commands,
        "permissions": { "mode": mode, "rules": rules },
        "settingsFiles": settings_files,
    }))
}

struct Topic {
    project_path: Option<String>,
    provider: Option<String>,
    mcp_policy: Option<String>,
}

/// A column as `if (row.x)` sees it. A value that is not text is Bun's to judge.
fn text(row: &rusqlite::Row, name: &str) -> rusqlite::Result<Option<String>> {
    Ok(row.get::<_, Option<String>>(name)?.filter(|s| !s.is_empty()))
}

/// Is this topic the registered global coordinator? `None`: cannot tell, ask Bun.
fn is_orchestrator(db: &Connection, topic_id: &str) -> Option<bool> {
    let found = db
        .query_row("SELECT 1 FROM global_orchestrator_sessions WHERE scope = 'global' AND topic_id = ? LIMIT 1", [topic_id], |_| Ok(()))
        .optional();
    match found {
        Ok(row) => Some(row.is_some()),
        Err(error) if error.to_string().contains("no such table") => Some(false),
        Err(_) => None,
    }
}

/// A topic without a folder of its own runs in the server's.
pub fn of_topic(db: &Connection, host: &Host, topic_id: &str) -> Option<Reply> {
    let topic = db
        .query_row("SELECT * FROM topics WHERE id = ?", [topic_id], |row| {
            Ok(Topic { project_path: text(row, "project_path")?, provider: text(row, "provider")?, mcp_policy: text(row, "mcp_policy")? })
        })
        .optional()
        .ok()?;
    let Some(topic) = topic else { return Some(Reply::json(404, &json!({ "error": "Topic not found" }))) };
    // The registry-backed coordinator has no project authority.
    if is_orchestrator(db, topic_id)? {
        return Some(Reply::json(403, &json!({ "error": "the global coordinator cannot inspect a project session environment", "code": "orchestrator_topic_invariant" })));
    }
    let dispatched = db
        .query_row("SELECT 1 FROM tasks WHERE assigned_topic_id = ? LIMIT 1", [topic_id], |_| Ok(()))
        .optional()
        .is_ok_and(|row| row.is_some());
    let home = home(host)?;
    let cwd: PathBuf = topic.project_path.as_ref().map(PathBuf::from).unwrap_or_else(|| host.cwd.clone());
    let cwd = cwd.to_str().filter(|c| Path::new(c).is_absolute())?;
    let session = Session { cwd, mcp_policy: topic.mcp_policy.as_deref(), provider: topic.provider.as_deref(), dispatched };
    Some(Reply::json(200, &resolve(host, &home, &session)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("s5-env-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn write(&self, path: &str, body: &str) {
            let file = self.0.join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, body).unwrap();
        }
        fn path(&self) -> String {
            self.0.to_str().unwrap().to_string()
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn database(project: &str) -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE topics (id TEXT, project_path TEXT, provider TEXT, mcp_policy TEXT); CREATE TABLE tasks (assigned_topic_id TEXT);").unwrap();
        db.execute("INSERT INTO topics VALUES ('t', ?, NULL, NULL)", [project]).unwrap();
        db.execute("INSERT INTO topics VALUES ('other', ?, 'codex', NULL)", [project]).unwrap();
        db.execute_batch("INSERT INTO tasks VALUES ('t')").unwrap();
        db
    }

    /// @covers SESSENV-01
    #[test]
    fn what_a_chat_inherits_in_bun_key_order() {
        let scratch = Scratch::new("inherit");
        let home = scratch.path();
        scratch.write(".claude/settings.json", r#"{"hooks":{"Stop":[{"matcher":"","hooks":[{"command":"say done"}]}]},"permissions":{"allow":["Read",""],"defaultMode":"plan"}}"#);
        scratch.write(".claude/commands/recap.md", "---\ndescription:  \"Sum up\"  \n---\n");
        scratch.write(".claude.json", r#"{"mcpServers":{"b":{"command":"node","args":["x.js","--api-key=abc"]},"a":{"url":"https://h/p?token=1"},"cold":{"command":"npx","args":["-y","pkg"]},"topics":{}}}"#);
        // Windows has no `HOME` of its own.
        let var = |name: &str| (name == if cfg!(windows) { "USERPROFILE" } else { "HOME" }).then(|| home.clone());
        let host = Host { cwd: "/nowhere".into(), var: &var };
        let db = database(&format!("{home}/project"));
        let reply = of_topic(&db, &host, "t").unwrap();
        assert!(reply.body.starts_with(r#"{"provider":null,"inherits":true,"mcp":{"policy":"inherit","strict":true,"source":"#), "{}", reply.body);
        let body: Value = serde_json::from_str(&reply.body).unwrap();
        let servers: Vec<(&str, &str)> = body["mcp"]["servers"].as_array().unwrap().iter().map(|s| (s["name"].as_str().unwrap(), s["state"].as_str().unwrap())).collect();
        assert_eq!(servers, [("topics", "mounted"), ("b", "mounted"), ("a", "mounted"), ("cold", "excluded")]);
        assert_eq!(body["mcp"]["servers"][1]["detail"], "node x.js --api-key=***");
        assert_eq!(body["mcp"]["servers"][2]["detail"], "https://h/p?***");
        assert_eq!(body["hooks"].as_array().unwrap().len(), 9);
        assert_eq!(body["hooks"][8]["matcher"], Value::Null);
        assert_eq!(body["commands"][0]["description"], "Sum up");
        assert_eq!(body["permissions"]["mode"], "plan");
        assert_eq!(body["permissions"]["rules"].as_array().unwrap().len(), 1);

        let other: Value = serde_json::from_str(&of_topic(&db, &host, "other").unwrap().body).unwrap();
        assert_eq!(other["inherits"], false);
        assert_eq!(other["mcp"]["servers"], json!([]));
        assert_eq!(of_topic(&db, &host, "nobody").unwrap().status, 404);
    }

    #[test]
    fn the_cut_counts_utf16_and_never_splits_a_pair() {
        assert_eq!(truncate(&"a".repeat(200)).unwrap().len(), 200);
        assert_eq!(truncate(&"a".repeat(201)).unwrap(), format!("{}\u{2026}", "a".repeat(199)));
        assert_eq!(truncate(&format!("{}😀tail", "a".repeat(198))), None);
    }

    /// @covers SESSENV-01
    #[test]
    fn a_path_is_joined_as_the_system_writes_it() {
        assert_eq!(join_on(false, "/a/b", &["..", ".claude", "x"]), "/a/.claude/x");
        assert_eq!(join_on(true, r"C:\Users\ada", &[".claude", "settings.json"]), r"C:\Users\ada\.claude\settings.json");
        assert_eq!(join_on(true, "C:/work", &["..", "..", "x/y"]), r"C:\x\y");
        assert_eq!(join_on(true, r"\\nas\share", &[".claude"]), r"\\nas\share\.claude");
    }
}
