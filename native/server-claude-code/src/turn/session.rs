//! Per-session plumbing of the provider: the MCP config file each spawn is
//! pinned to, the persisted CLI session id (resume or fresh) and the stderr
//! patterns of a refused resume or fork.
//!
//! The database functions take a connection: call them inside `Db::read` or
//! `Db::write`. The one table written is [`OWNED_TABLES`].

use topics_server_chat::checks::permission_policy;
use std::fs::File;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_core::js;

use super::persistent_process::SpawnMeta;
use super::text::entries;
use crate::ports::turn::{AppRoot, Dispatch, ForkFrom, InheritedMcp, McpHost, StartHost};

pub const OWNED_TABLES: &[&str] = &["claude_code_sessions"];

// ---------------------------------------------------------------- MCP config

/// `os.tmpdir()`, read at every call.
fn tmpdir() -> PathBuf {
    if cfg!(unix) {
        let set = ["TMPDIR", "TMP", "TEMP"].iter().find_map(|k| std::env::var_os(k).filter(|v| !v.is_empty()));
        set.map_or_else(|| PathBuf::from("/tmp"), PathBuf::from)
    } else {
        std::env::temp_dir()
    }
}

pub fn mcp_config_dir() -> PathBuf {
    tmpdir().join("topics-mcp")
}

/// Where the server itself is reached from this host.
pub fn topics_app_base_url(app_root: &AppRoot) -> String {
    let env = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
    let port = env("PORT").unwrap_or_else(|| "3333".into());
    let certs = app_root.join("certs");
    let tls = env("NO_TLS").is_none() && certs.join("fullchain.pem").exists() && certs.join("key.pem").exists();
    format!("{}://127.0.0.1:{port}", if tls { "https" } else { "http" })
}

/// Deterministic, so a re-spawn overwrites the same file.
pub fn mcp_config_path_for_session(session_key: &str) -> PathBuf {
    // One `_` per UTF-16 unit, as the JavaScript pattern without `u` replaces.
    let safe: String = session_key
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') { c.to_string() } else { "_".repeat(c.len_utf16()) })
        .collect();
    mcp_config_dir().join(format!("{safe}.json"))
}

/// The inherited servers, or `None` when the session must not be scoped.
pub fn resolve_inherited_mcp_servers(host: &dyn McpHost) -> Option<Map<String, Value>> {
    let InheritedMcp { servers, excluded } = host.resolve_inherited_mcp();
    for e in excluded.iter().filter(|e| e.reason == "cold-boot") {
        println!("[claude-code] MCP not inherited: {} ({})", e.name, e.detail);
    }
    servers
}

/// The stdio spawn spec of the Topics MCP bridge. No secret travels in argv.
pub fn topics_mcp_bridge_spec(session_key: &str, profile: Option<&str>, host: &dyn McpHost, app_root: &AppRoot) -> Result<Value, String> {
    host.issue_session_token_file(&host.topics_home(), session_key)?;
    let mut flags = vec![format!("--base-url={}", topics_app_base_url(app_root)), format!("--session-key={session_key}")];
    if let Some(profile) = profile.filter(|p| !p.is_empty()) {
        flags.push(format!("--profile={profile}"));
    }
    flags.push(format!("--topics-home={}", host.topics_home()));
    let (command, args) = host.bridge_launch(&flags);
    Ok(json!({ "command": command, "args": args }))
}

#[derive(Debug, Clone, PartialEq)]
pub struct McpConfig {
    pub path: PathBuf,
    /// Run with `--strict-mcp-config`.
    pub strict: bool,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct McpConfigOptions<'a> {
    pub mcp_policy: Option<&'a str>,
    pub global_orchestrator: bool,
}

pub fn write_mcp_config_for_session(
    session_key: &str,
    opts: McpConfigOptions<'_>,
    host: &dyn McpHost,
    app_root: &AppRoot,
) -> Result<McpConfig, String> {
    let _ = std::fs::create_dir_all(mcp_config_dir());
    let only_bridge = if opts.global_orchestrator {
        Some("global-orchestrator")
    } else {
        (opts.mcp_policy == Some("bridge-only")).then_some("dispatch")
    };
    let mut servers = Map::new();
    let strict = match only_bridge {
        Some(profile) => {
            servers.insert("topics".into(), topics_mcp_bridge_spec(session_key, Some(profile), host, app_root)?);
            true
        }
        None => {
            servers.insert("topics".into(), topics_mcp_bridge_spec(session_key, None, host, app_root)?);
            let inherited = resolve_inherited_mcp_servers(host);
            let gateway = host.gateway_server_spec(&topics_app_base_url(app_root), &host.topics_home());
            let strict = inherited.is_some();
            servers.extend(inherited.unwrap_or_default());
            if let Some(gateway) = gateway {
                servers.insert("gateway".into(), gateway);
            }
            strict
        }
    };
    let path = mcp_config_path_for_session(session_key);
    write_private(&path, &pretty(&json!({ "mcpServers": servers }), 0)).map_err(|e| e.to_string())?;
    Ok(McpConfig { path, strict })
}

/// 0600: the file carries the inherited servers' `env` blocks.
fn write_private(path: &Path, text: &str) -> std::io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)?.write_all(text.as_bytes())?;
    // The mode above applies on create only.
    #[cfg(unix)]
    let _ = std::fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o600));
    Ok(())
}

/// `JSON.stringify(value, null, 2)`.
fn pretty(value: &Value, depth: usize) -> String {
    let pad = "  ".repeat(depth + 1);
    let close = "  ".repeat(depth);
    match value {
        Value::Array(items) if !items.is_empty() => {
            let body: Vec<String> = items.iter().map(|i| format!("{pad}{}", pretty(i, depth + 1))).collect();
            format!("[\n{}\n{close}]", body.join(",\n"))
        }
        Value::Object(map) if !map.is_empty() => {
            let body: Vec<String> = entries(map)
                .into_iter()
                .map(|(k, v)| format!("{pad}{}: {}", js::stringify(&Value::from(k.as_str())), pretty(v, depth + 1)))
                .collect();
            format!("{{\n{}\n{close}}}", body.join(",\n"))
        }
        other => js::stringify(other),
    }
}

pub fn cleanup_mcp_config_for_session(session_key: &str) {
    let _ = std::fs::remove_file(mcp_config_path_for_session(session_key));
}

// ---------------------------------------------------------------- CLI session id

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeSessionId {
    pub id: String,
    pub is_new: bool,
}

fn new_uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// `None`: no database yet, a transient id.
pub fn get_or_create_claude_session_id(db: Option<&Connection>, session_key: &str) -> rusqlite::Result<ClaudeSessionId> {
    let id = new_uuid();
    let Some(db) = db else { return Ok(ClaudeSessionId { id, is_new: true }) };
    let now = js::iso_time(js::now_ms());
    // One statement: a SELECT then INSERT raced between two callers.
    let stored: String = db.query_row(
        "INSERT INTO claude_code_sessions (session_key, claude_session_id, created_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(session_key) DO UPDATE SET updated_at = excluded.updated_at
         RETURNING claude_session_id",
        rusqlite::params![session_key, id, now, now],
        |row| row.get(0),
    )?;
    Ok(ClaudeSessionId { is_new: stored == id, id: stored })
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionStart {
    pub claude_session_id: String,
    pub is_new_session: bool,
    pub fork_from: Option<ForkFrom>,
    pub needs_history_replay: bool,
}

/// A line that proves the history is there: a real answer, or the recap itself.
fn holds_history(line: &str) -> bool {
    if line.contains(r#""type":"user""#) && line.contains("<conversation_recap>") {
        return true;
    }
    if !line.contains(r#""type":"assistant""#) {
        return false;
    }
    // `<synthetic>` is the CLI's own filler ("No response requested.", API errors).
    serde_json::from_str::<serde_json::Value>(line)
        .is_ok_and(|entry| entry["type"] == "assistant" && entry["message"]["model"] != "<synthetic>")
}

/// True when the transcript exists and holds neither an answer of the model nor a
/// recap: interrupted after it took the first message and before it recorded it,
/// the CLI resumes such a session with no memory of the chat
/// (`claude/transcript-history.ts`). An unreadable file is not this case.
fn transcript_lost_history(file: &Path) -> bool {
    let Ok(open) = File::open(file) else { return false };
    // An answered session says so within its first lines: the read stops there.
    for line in BufReader::new(open).split(b'\n') {
        let Ok(line) = line else { return false };
        if holds_history(&String::from_utf8_lossy(&line)) {
            return false;
        }
    }
    true
}

/// The session a spawn starts: a new one, or a resumed one whose transcript never
/// got the chat, owes it the recap (CCLI-06).
pub fn plan_claude_session_start(
    db: Option<&Connection>,
    session_key: &str,
    workspace: &str,
    host: &dyn StartHost,
) -> Result<SessionStart, String> {
    let ClaudeSessionId { id, is_new } = get_or_create_claude_session_id(db, session_key).map_err(|e| e.to_string())?;
    let mut fork_from = None;
    if !is_new {
        // A transcript the CLI's 30-day cleanup swept is put back before `--resume`.
        host.restore_swept_transcript(workspace, &id, &format!("chat {session_key}"));
        let exists = host.claude_transcript_path(workspace, &id).exists();
        fork_from = host.fork_start(session_key, &id, exists);
    }
    // A fork's first start takes its memory from the parent's transcript.
    let transcript = if is_new || fork_from.is_some() { None } else { host.find_claude_transcript(workspace, &id) };
    let history_owed = is_new || transcript.is_some_and(|file| transcript_lost_history(&file));
    let needs_history_replay = history_owed && host.has_prior_messages(session_key)?;
    Ok(SessionStart { claude_session_id: id, is_new_session: is_new, fork_from, needs_history_replay })
}

/// Never inserts: a reattach must not conjure a row.
pub fn peek_claude_session_id(db: &Connection, session_key: &str) -> Option<String> {
    db.query_row("SELECT claude_session_id FROM claude_code_sessions WHERE session_key = ?", [session_key], |row| row.get::<_, Option<String>>(0))
        .optional()
        .ok()
        .flatten()
        .flatten()
}

/// The CLI lost the session: the next spawn starts fresh.
pub fn forget_claude_session_id(db: &Connection, session_key: &str) -> rusqlite::Result<()> {
    db.execute("DELETE FROM claude_code_sessions WHERE session_key = ?", [session_key])?;
    Ok(())
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnOverrides {
    pub effort: Option<String>,
    pub model: Option<String>,
    pub mcp_policy: Option<String>,
    pub autonomy: Option<String>,
    pub dispatched: bool,
}

fn model_shape(model: &str) -> bool {
    !model.is_empty() && model.len() <= 64 && model.bytes().all(|b| b.is_ascii_alphanumeric() || b"._[]-".contains(&b))
}

/// The topic's spawn-time choices; all empty when they cannot be read.
pub fn get_topic_spawn_overrides_for_session(db: &Connection, session_key: &str, dispatch: &dyn Dispatch) -> SpawnOverrides {
    let row = db
        .query_row(
            "SELECT effort, model, provider, mcp_policy, autonomy_level FROM topics WHERE session_key = ? LIMIT 1",
            [session_key],
            |row| {
                let text = |i: usize| row.get::<_, Option<String>>(i);
                Ok((text(0)?, text(1)?, text(2)?, text(3)?, text(4)?))
            },
        )
        .optional();
    let Ok(Some((effort, model, provider, mcp_policy, autonomy))) = row else { return SpawnOverrides::default() };
    // The policy in force decides the level of the spawn, not the stored one.
    let autonomy = match permission_policy::session_row(db, session_key) {
        Some((stored, policy, project)) => permission_policy::effective_level(db, stored.as_deref(), policy.as_deref(), project.as_deref()),
        None => autonomy,
    };
    let dispatched = dispatch.is_dispatched(session_key);
    // A model stored under another provider must not reach `--model`.
    let ours = matches!(provider.as_deref(), None | Some("claude-code" | "claude-code-team"));
    let model = model.filter(|m| ours && model_shape(m));
    SpawnOverrides { effort, model, mcp_policy, autonomy, dispatched }
}

// ---------------------------------------------------------------- refused starts

// Matched against an ASCII-lowercased copy, which is what `/i` without `u` folds.
static MISSING: LazyLock<Option<Regex>> = LazyLock::new(|| {
    let s = r"[\s\x{feff}]";
    Regex::new(&format!(
        r"session{s}+(not{s}+found|does not exist)|no{s}+such{s}+session|could not find session|session id [^\n\r\x{{2028}}\x{{2029}}]* not found|no conversation found with session id"
    ))
    .ok()
});
static FORK_REFUSED: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"no message found with message\.uuid|unknown option[^\n\r\x{2028}\x{2029}]*--(fork-session|resume-session-at)").ok()
});

fn matches(re: &Option<Regex>, text: &str) -> bool {
    re.as_ref().is_some_and(|re| re.is_match(&text.to_ascii_lowercase()))
}

pub fn looks_like_missing_session_error(stderr_chunk: &str) -> bool {
    matches(&MISSING, stderr_chunk)
}

pub fn looks_like_failed_start(meta: &SpawnMeta, text: &str) -> bool {
    looks_like_missing_session_error(text) || (meta.fork_from.is_some() && matches(&FORK_REFUSED, text))
}


#[cfg(test)]
mod policy_tests {
    use super::*;
    use topics_server_shared::server::autonomy_mode::permission_mode_for_autonomy;

    struct NotDispatched;
    impl Dispatch for NotDispatched {
        fn is_dispatched(&self, _: &str) -> bool {
            false
        }
    }

    /// The CLI is started on the policy in force: a chat under «Approva per me» asks
    /// for every command instead of running on its stored level.
    #[test]
    fn the_cli_permission_mode_follows_the_policy_in_force() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE topics (session_key TEXT, effort TEXT, model TEXT, provider TEXT, mcp_policy TEXT, autonomy_level TEXT, permission_policy TEXT, project_path TEXT);
             CREATE TABLE projects (id TEXT, path TEXT, permission_policy TEXT, permission_rules TEXT, archived INTEGER DEFAULT 0);
             CREATE TABLE app_settings (id INTEGER, default_permission_policy TEXT);
             INSERT INTO projects (id, path, permission_policy) VALUES ('s', '/w/strict', 'ask');
             INSERT INTO topics (session_key, autonomy_level, permission_policy, project_path) VALUES
               ('nobody-chose', 'auto-apply', NULL, NULL), ('strict', 'yolo', NULL, '/w/strict/sub'), ('pinned', 'auto-apply', 'yolo', '/w/strict');",
        )
        .unwrap();
        let mode = |key: &str| permission_mode_for_autonomy(get_topic_spawn_overrides_for_session(&db, key, &NotDispatched).autonomy.as_deref());
        assert_eq!((mode("nobody-chose"), mode("strict"), mode("pinned")), ("default", "plan", "bypassPermissions"));
    }
}
