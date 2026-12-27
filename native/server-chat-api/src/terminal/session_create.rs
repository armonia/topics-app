//! Spawning a terminal pane, and labelling its tab from the CLI's own session.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::ports::{SessionCreatePorts, TerminalSession};

const AUTO_NAME_FIRST_SWEEP: Duration = Duration::from_secs(8);
const AUTO_NAME_SWEEP: Duration = Duration::from_secs(45);

/// The arguments of `createSession`, with its defaults.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionRequest {
    pub id: String,
    pub name: String,
    pub cwd: String,
    pub command: Option<String>,
    pub cols: u32,
    pub rows: u32,
    pub topic_id: Option<String>,
    pub session_type: String,
    pub skip_permissions: bool,
    pub claude_session_id: Option<String>,
    pub parent_session_key: Option<String>,
    pub name_source: String,
    /// `None`: `undefined`, read back from the sub-agent's row. `Some(Null)`: none.
    #[serde(deserialize_with = "given")]
    pub launch: Option<Value>,
}

fn given<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    serde::Deserialize::deserialize(d).map(Some)
}

impl Default for SessionRequest {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            cwd: String::new(),
            command: None,
            cols: 120,
            rows: 30,
            topic_id: None,
            session_type: "shell".into(),
            skip_permissions: true,
            claude_session_id: None,
            parent_session_key: None,
            name_source: "default".into(),
            launch: None,
        }
    }
}

fn set_text(s: &Option<String>) -> Option<&str> {
    s.as_deref().filter(|s| !s.is_empty())
}

/// `path.basename` for the platform.
fn basename(path: &str, windows: bool) -> &str {
    let separator = |c: char| c == '/' || (windows && c == '\\');
    let path = match path.as_bytes() {
        [drive, b':', ..] if windows && drive.is_ascii_alphabetic() => &path[2..],
        _ => path,
    };
    let trimmed = path.trim_end_matches(separator);
    trimmed.rsplit(separator).next().unwrap_or("")
}

fn install_hint(base: &str) -> Option<&'static str> {
    Some(match base {
        "claude" => "https://claude.com/product/claude-code",
        "codex" => "npm i -g @openai/codex",
        "opencode" => "npm i -g opencode-ai",
        "kimi" => "curl https://code.kimi.com/kimi-code/install.sh | bash",
        "muse" => "curl -fsSL https://dev.meta.ai/install.sh | bash",
        _ => return None,
    })
}

fn missing_cli(file: &str) -> String {
    let lower = file.to_ascii_lowercase();
    let base = [".exe", ".cmd", ".bat"].iter().find(|ext| lower.ends_with(**ext)).map_or(file, |ext| &file[..file.len() - ext.len()]);
    let hint = install_hint(base).map(|h| format!(". Install it with: {h}")).unwrap_or_default();
    format!("\"{base}\" is not installed on this machine{hint}. Topics runs the CLI you already have; it does not bundle it.")
}

/// `createSession`. `Err` carries what Bun throws.
pub async fn create_session<P: SessionCreatePorts>(ports: Arc<P>, request: SessionRequest) -> Result<TerminalSession, String> {
    let p = &*ports;
    let SessionRequest { id, mut name, cwd, command, cols, rows, topic_id, session_type, skip_permissions, claude_session_id, parent_session_key, name_source, mut launch } = request;
    let command = set_text(&command).map(str::to_string);
    let given = set_text(&claude_session_id);
    let parent = set_text(&parent_session_key);
    let claude_kind = session_type == "claude-code" || session_type == "claude-code-team";
    // A sub-agent keeps the model, profile and effort it was spawned with across every relaunch.
    let subagent = if parent.is_some() && claude_kind { p.get_subagent(&id) } else { None };
    if let (None, Some(row)) = (&launch, &subagent) {
        launch = Some(json!({ "model": row["model"], "agent": row["agentType"], "effort": row["effort"] }));
    }
    let launch = launch.filter(|l| !l.is_null());

    let mut resolved = claude_session_id.clone();
    if claude_kind && given.is_none() {
        resolved = Some(p.new_uuid());
    }

    let (file, args): (String, Vec<String>) = if claude_kind {
        let file = p.resolve_claude_bin().unwrap_or_else(|| "claude".into());
        if let Some(previous) = given {
            p.restore_swept_transcript(&cwd, previous, &format!("tab {id}"));
        }
        // Non-fatal: without the bridge config there is only no browser tool.
        let mcp = p.write_mcp_config(&id).unwrap_or(None);
        let mut input = Map::new();
        if let Some(resume) = &claude_session_id {
            input.insert("resume".into(), resume.clone().into());
        }
        if let Some(session) = &resolved {
            input.insert("sessionId".into(), session.clone().into());
        }
        input.insert("skipPermissions".into(), skip_permissions.into());
        let effort = if launch.is_some() { Value::Null } else { p.pane_effort(topic_id.as_deref()) };
        if let Some(launch) = &launch {
            input.insert("launch".into(), launch.clone());
        }
        input.insert("effort".into(), effort);
        input.insert("mcp".into(), mcp.unwrap_or(Value::Null));
        (file, p.claude_pane_args(Value::Object(input)))
    } else if session_type == "codex" {
        let file = p.resolve_codex_bin().unwrap_or_else(|| "codex".into());
        let mut args = match given {
            Some(previous) if p.codex_rollout_exists(previous) => vec!["resume".to_string(), previous.to_string()],
            _ => Vec::new(),
        };
        if let Some(effort) = p.codex_reasoning_effort().filter(|e| !e.is_empty()) {
            args.push("-c".into());
            args.push(format!("model_reasoning_effort={}", Value::from(effort)));
        }
        (file, args)
    } else if session_type == "opencode" {
        let shell = p.env_var("SHELL").filter(|s| !s.is_empty()).unwrap_or_else(|| "/bin/zsh".into());
        (shell, vec!["-lic".into(), "exec opencode -m cerebras/gemma-4-31b".into()])
    } else if session_type == "kimi-code" {
        (p.resolve_kimi_bin().unwrap_or_else(|| "kimi".into()), Vec::new())
    } else if session_type == "muse" {
        (p.resolve_muse_bin().unwrap_or_else(|| "muse".into()), Vec::new())
    } else if let Some(command) = &command {
        let mut parts = command.split(' ').map(str::to_string);
        (parts.next().unwrap_or_default(), parts.collect())
    } else if p.is_windows() {
        let shell = p.env_var("TOPICS_SHELL").filter(|s| !s.is_empty()).unwrap_or_else(|| "powershell.exe".into());
        (shell, vec!["-NoLogo".into()])
    } else {
        let shell = p.env_var("SHELL").filter(|s| !s.is_empty()).unwrap_or_else(|| "/bin/zsh".into());
        (shell, vec!["-l".into()])
    };

    // HOME is pinned to the real one, PATH augmented for a minimal service environment.
    let env = if claude_kind {
        let mut env = json!({ "CLAUDECODE": null, "PATH": p.augment_path(), "HOME": p.real_home() });
        if session_type == "claude-code-team" {
            env["CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS"] = "1".into();
        }
        Some(env)
    } else if matches!(session_type.as_str(), "codex" | "opencode" | "kimi-code" | "muse") {
        Some(json!({ "PATH": p.augment_path(), "HOME": p.real_home() }))
    } else {
        None
    };

    // A missing agent is named here, with how to install it.
    if session_type != "shell" && command.is_none() {
        let bare = !file.contains('/') && !file.contains('\\');
        if bare && !p.which(&file) {
            return Err(missing_cli(&file));
        }
    }

    let spawned_at = p.now_ms();
    let mut message = json!({ "type": "create", "id": id, "shell": file, "args": args, "cwd": cwd, "cols": cols, "rows": rows });
    if let Some(env) = env {
        message["env"] = env;
    }
    let pty_pid = p.create_pty(message).await?;

    // An agent's PTY is demoted at birth; the owner's shells keep their priority.
    if let Some(pid) = pty_pid.filter(|pid| *pid != 0) {
        if p.is_agent_workspace(&cwd, parent_session_key.as_deref(), &p.home_dir()) {
            p.lower_priority(pid);
        }
    }
    if session_type == "shell" && name_source == "default" {
        let dir = basename(&cwd, p.is_windows());
        if !dir.is_empty() {
            name = dir.to_string();
        }
    }
    let session = TerminalSession {
        id: id.clone(),
        name: name.clone(),
        name_source: name_source.clone(),
        created_at: topics_server_core::js::iso_time(p.now_ms()),
        cwd: cwd.clone(),
        command: if session_type == "claude-code" { "claude".into() } else { command.clone().unwrap_or_else(|| file.clone()) },
        cols,
        rows,
        topic_id: topic_id.clone(),
        kind: session_type.clone(),
        skip_permissions,
        claude_session_id: resolved.clone(),
        pty_pid,
        parent_session_key: parent_session_key.clone(),
    };
    p.put_session(session.clone());
    if subagent.as_ref().is_some_and(|row| row["state"] != "running") {
        p.set_subagent_state(&id, "running");
    }
    let row = json!([
        id, name, name_source, cwd, session.command, session_type, set_text(&topic_id), cols, rows,
        u8::from(skip_permissions), session.created_at, set_text(&resolved), parent,
    ]);
    if let Err(error) = p.persist_session(row) {
        eprintln!("[Terminal] FAILED to persist session {id} (type={session_type}), it will NOT survive a restart: {error}");
    }
    // Topic-less claude sessions register so their hooks resolve.
    if let Some(claude) = set_text(&resolved).filter(|_| claude_kind) {
        p.register_terminal_session(claude, &cwd);
    }
    // Codex mints its own session id: find it in the rollout it writes.
    if session_type == "codex" {
        tokio::spawn(capture_codex_id(Arc::clone(&ports), id, cwd, spawned_at));
    }
    Ok(session)
}

/// Polls for the rollout codex just wrote; stops when the pane is closed.
pub async fn capture_codex_id<P: SessionCreatePorts>(ports: Arc<P>, session_id: String, cwd: String, since_ms: i64) {
    let mut wait = Duration::from_millis(800);
    for _ in 0..12 {
        tokio::time::sleep(wait).await;
        wait = Duration::from_millis(1000);
        if ports.session(&session_id).is_none() {
            return;
        }
        let Some(found) = ports.discover_codex_session_id(&cwd, since_ms) else { continue };
        if let Some(mut session) = ports.session(&session_id).filter(|s| s.claude_session_id.as_deref() != Some(&found)) {
            session.claude_session_id = Some(found.clone());
            ports.put_session(session);
            if let Err(error) = ports.persist_resume_pointer(&session_id, &found) {
                eprintln!("[Terminal] codex session-id persist failed for {session_id}: {error}");
            }
            ports.broadcast_terminal_sessions();
            auto_name_codex_session(&*ports, &found);
        }
        return;
    }
}

/// Renames a tab, unless the title is empty or the one it has.
fn rename<P: SessionCreatePorts>(ports: &P, mut session: TerminalSession, title: Option<String>) {
    let Some(title) = title.filter(|t| !t.is_empty() && *t != session.name) else { return };
    let id = session.id.clone();
    session.name = title.clone();
    session.name_source = "auto".into();
    ports.put_session(session);
    if let Err(error) = ports.persist_auto_name(&id, &title) {
        eprintln!("[Terminal] auto-name persist failed for {id}: {error}");
    }
    ports.broadcast_terminal_sessions();
}

pub fn auto_name_claude_session<P: SessionCreatePorts>(ports: &P, claude_session_id: &str, transcript_path: Option<&str>) {
    if claude_session_id.is_empty() {
        return;
    }
    let target = ports.sessions().into_iter().find(|s| {
        s.claude_session_id.as_deref() == Some(claude_session_id) && (s.kind == "claude-code" || s.kind == "claude-code-team")
    });
    // A manual rename wins.
    let Some(target) = target.filter(|t| t.name_source != "user") else { return };
    let path = match transcript_path.filter(|p| !p.trim().is_empty()) {
        Some(path) => path.to_string(),
        None => ports.claude_transcript_path(&target.cwd, claude_session_id),
    };
    let title = ports.claude_session_title(&path);
    rename(ports, target, title);
}

pub fn auto_name_codex_session<P: SessionCreatePorts>(ports: &P, rollout_id: &str) {
    if rollout_id.is_empty() {
        return;
    }
    let target = ports.sessions().into_iter().find(|s| s.claude_session_id.as_deref() == Some(rollout_id) && s.kind == "codex");
    let Some(target) = target.filter(|t| t.name_source != "user") else { return };
    let Some(path) = ports.codex_rollout_path(rollout_id).filter(|p| !p.is_empty()) else { return };
    let title = ports.codex_session_title(&path);
    rename(ports, target, title);
}

/// Takes the terminal session id: opencode's own id exists only after the first prompt.
pub fn auto_name_opencode_session<P: SessionCreatePorts>(ports: &P, terminal_session_id: &str) {
    let target = ports.session(terminal_session_id).filter(|s| s.kind == "opencode" && s.name_source != "user");
    let Some(mut target) = target else { return };
    let opencode = match target.claude_session_id.clone().filter(|c| !c.is_empty()) {
        Some(id) => id,
        None => {
            let since = ports.date_ms(&target.created_at).unwrap_or(0);
            let Some(found) = ports.discover_opencode_session_id(&target.cwd, since).filter(|f| !f.is_empty()) else { return };
            target.claude_session_id = Some(found.clone());
            ports.put_session(target.clone());
            if let Err(error) = ports.persist_resume_pointer(&target.id, &found) {
                eprintln!("[Terminal] opencode session-id persist failed for {}: {error}", target.id);
            }
            found
        }
    };
    let title = ports.opencode_session_title(&opencode);
    rename(ports, target, title);
}

pub fn sweep_auto_name_claude_sessions<P: SessionCreatePorts>(ports: &P) {
    for s in ports.sessions() {
        if (s.kind == "claude-code" || s.kind == "claude-code-team") && s.name_source != "user" {
            if let Some(claude) = set_text(&s.claude_session_id) {
                auto_name_claude_session(ports, claude, None);
            }
        }
    }
}

pub fn sweep_auto_name_opencode_sessions<P: SessionCreatePorts>(ports: &P) {
    for s in ports.sessions() {
        if s.kind == "opencode" && s.name_source != "user" {
            auto_name_opencode_session(ports, &s.id);
        }
    }
}

/// The safety net Bun starts at import: after 8 s, then every 45 s. The wiring spawns it.
pub async fn auto_name_sweeps<P: SessionCreatePorts>(ports: Arc<P>) {
    let start = tokio::time::Instant::now();
    let both = || {
        sweep_auto_name_claude_sessions(&*ports);
        sweep_auto_name_opencode_sessions(&*ports);
    };
    tokio::time::sleep_until(start + AUTO_NAME_FIRST_SWEEP).await;
    both();
    let mut every = tokio::time::interval_at(start + AUTO_NAME_SWEEP, AUTO_NAME_SWEEP);
    loop {
        every.tick().await;
        both();
    }
}
