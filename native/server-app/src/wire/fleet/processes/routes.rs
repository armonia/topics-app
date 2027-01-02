//! The HTTP routes of `routes/processes.ts`, `routes/command-runs.ts` and
//! `GET /api/processes`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Path as Segments, RawQuery};
use axum::http::{HeaderMap, Uri};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Map, Value};
use topics_server_chat::checks::global_orchestrator_session::{is_global_orchestrator_session, is_global_orchestrator_topic};
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_core::{dirs, js, paths, Ctx, Db, Reply, Role};
use topics_server_fleet::api::commands::*;
use topics_server_fleet::api::processes as machine;
use topics_server_shared::server::agent_auth::agent_auth_ok;
use topics_server_system_around::api::{latest_runs, CommandRun, ListenAddress};
use topics_server_system_around::housekeeping::log_buffer;
use topics_server_system_around::processes::{command_runs, command_services, ports::CommandFilesPort};

use super::host::{block, guard, Frames, WireHost};
use super::{loops, password, Fleet};
use crate::wire::chat_around::person::headers_of;
use crate::App;

const SCRIPTS_CACHE_MS: i64 = SCRIPTS_CACHE_TTL as i64;
const VIEW_OPEN_MS: i64 = 15_000;

#[derive(Clone)]
struct State {
    fleet: Arc<Fleet>,
    /// See `router` in the parent: never the pool the host reads through.
    own: Db,
    port: u16,
    /// The checkout or bundle the server runs from.
    root: std::path::PathBuf,
    app: Arc<App>,
}

fn failed(status: u16, message: impl std::fmt::Display) -> Response {
    Reply::json_status(status, json!({ "error": message.to_string() }))
}

/// Everything here may spawn, probe or read the database: off the async threads.
async fn blocking(work: impl FnOnce() -> Response + Send + 'static) -> Response {
    tokio::task::spawn_blocking(work).await.unwrap_or_else(|error| failed(500, error))
}

/// `req.json()`, `Null` when it is not JSON.
fn body_of(bytes: &Bytes) -> Value {
    serde_json::from_slice(bytes).unwrap_or(Value::Null)
}

fn truthy_text(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) if n.as_f64() != Some(0.0) => Some(n.to_string()),
        _ => None,
    }
}

/// `URLSearchParams`.
pub(super) fn query_of(raw: Option<String>) -> HashMap<String, String> {
    fn decode(text: &str) -> String {
        let bytes = text.as_bytes();
        let mut out = Vec::with_capacity(bytes.len());
        let mut i = 0;
        while i < bytes.len() {
            let hex = |at: usize| bytes.get(at).and_then(|b| (*b as char).to_digit(16));
            match (bytes[i], hex(i + 1), hex(i + 2)) {
                (b'%', Some(high), Some(low)) => {
                    out.push((high * 16 + low) as u8);
                    i += 2;
                }
                (b'+', ..) => out.push(b' '),
                (other, ..) => out.push(other),
            }
            i += 1;
        }
        String::from_utf8_lossy(&out).into_owned()
    }
    let mut out = HashMap::new();
    for pair in raw.unwrap_or_default().split('&').filter(|p| !p.is_empty()) {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        out.entry(decode(key)).or_insert_with(|| decode(value));
    }
    out
}

/// `parseInt` of an offset; what is not a number reads from the start.
fn offset_of(query: &HashMap<String, String>) -> u64 {
    let digits: String = query.get("offset").map(|o| o.trim_start().chars().take_while(char::is_ascii_digit).collect()).unwrap_or_default();
    digits.parse().unwrap_or(0)
}

struct TopicRow {
    id: String,
    name: Option<String>,
    project_path: Option<String>,
    worktree_id: Option<String>,
}

fn topic_of_session(db: &Connection, session_key: &str) -> Option<TopicRow> {
    db.query_row("SELECT id, name, project_path, worktree_id FROM topics WHERE session_key = ?", [session_key], |r| {
        Ok(TopicRow { id: r.get(0)?, name: r.get(1)?, project_path: r.get(2)?, worktree_id: r.get(3)? })
    })
    .optional()
    .ok()
    .flatten()
}

impl State {
    fn read<T>(&self, query: impl FnOnce(&Connection) -> T) -> Option<T> {
        self.own.read_blocking(|db| Ok(query(db))).ok()
    }

    fn commands(&self) -> &Commands {
        &self.fleet.commands
    }

    fn host(&self) -> &WireHost {
        &self.fleet.host
    }

    fn topic(&self, session_key: &str) -> Option<TopicRow> {
        self.read(|db| topic_of_session(db, session_key)).flatten()
    }

    /// `resolveTopicCwd`: a ready worktree, else the project path.
    fn topic_cwd(&self, topic: &TopicRow) -> Option<String> {
        let ready = topic.worktree_id.as_deref().filter(|w| !w.is_empty()).and_then(|id| {
            self.read(|db| db.query_row("SELECT abs_path FROM worktrees WHERE id = ? AND status = 'ready'", [id], |r| r.get::<_, String>(0)).ok()).flatten()
        });
        if ready.is_some() {
            return ready;
        }
        let input = topic.project_path.as_deref().filter(|p| !p.is_empty())?;
        let expanded = match input.strip_prefix('~') {
            Some(rest) => format!("{}{rest}", dirs::home().to_string_lossy()),
            None => input.to_string(),
        };
        let resolved = paths::text(&paths::resolve(expanded));
        (!paths::is_secret(&resolved)).then_some(resolved)
    }

    /// `resolveSessionCwd`: the topic's folder, or the terminal's own.
    fn session_cwd(&self, session_key: &str) -> Result<String, Response> {
        // The coordinator has no project authority, whatever its topic says.
        if self.read(|db| is_global_orchestrator_session(db, session_key)).unwrap_or(false) {
            return Err(Reply::json_status(403, json!({ "error": "the global coordinator cannot access project scripts", "code": "orchestrator_topic_invariant" })));
        }
        if let Some(topic) = self.topic(session_key) {
            return self.topic_cwd(&topic).ok_or_else(|| failed(400, "This topic has no project directory. Bind it to a project first."));
        }
        let terminal = self
            .read(|db| db.query_row("SELECT cwd FROM terminal_sessions WHERE id = ?", [session_key], |r| r.get::<_, Option<String>>(0)).ok().flatten())
            .flatten()
            .filter(|cwd| !cwd.is_empty());
        terminal.ok_or_else(|| failed(404, "No topic bound to this session"))
    }

    /// `worktreePortEnv`: TOPICS_PORT for a checkout Topics manages.
    fn worktree_port(&self, project_path: &str) -> Option<u64> {
        let env = topics_server_projects::Env {
            home: dirs::home(),
            topics_home: dirs::topics_home(),
            worktrees_dir: std::env::var("TOPICS_WORKTREES_DIR").ok(),
            state_dir: self.host().ctx.data_dir.clone(),
        };
        let target = paths::text(&paths::resolve(project_path));
        let request = topics_server_projects::Request { method: "GET", path: "/api/worktrees", query: "", body: b"", device_id: None };
        let reply = self.read(|db| topics_server_projects::handle(&env, db, &request)).flatten()?;
        let list = reply.body.as_array().or_else(|| reply.body["worktrees"].as_array())?;
        list.iter().find(|w| w["absPath"].as_str().is_some_and(|p| paths::text(&paths::resolve(p)) == target)).and_then(|w| w["port"].as_u64())
    }

    /// `ownerOfPid` over every tracked tree, then the listeners to avoid.
    fn ports_in_use(&self) -> Vec<Value> {
        let mut owners = HashMap::new();
        let (running, _) = self.commands().listed_rows(None);
        for row in running {
            let Some(pid) = row.pid.and_then(|p| u32::try_from(p).ok()) else { continue };
            for child in block(&self.host().handle, machine::descendant_pids(pid, false)).unwrap_or_default() {
                owners.entry(child).or_insert_with(|| row.project_path.clone());
            }
        }
        ports_in_use(&listening_ports(PORT_CACHE_TTL), &owners, self.port)
    }

    /// The `{ scripts }` payload, of one project or of all.
    fn scripts(&self, project: Option<&str>, with_ports: bool) -> Vec<Value> {
        let (running, recent) = self.commands().listed_rows(project);
        let pids: Vec<u32> = running.iter().filter_map(|r| r.pid.and_then(|p| u32::try_from(p).ok())).collect();
        let ports: HashMap<u32, Vec<u16>> = if with_ports { self.commands().ports_for_processes(&pids).into_iter().collect() } else { HashMap::new() };
        let shown = |row: &ScriptProcess, live: bool| {
            let mut out = public_row(row);
            let found = row.pid.and_then(|p| u32::try_from(p).ok()).filter(|_| live).and_then(|p| ports.get(&p));
            out.insert("ports".into(), json!(found.cloned().unwrap_or_default()));
            if live {
                // Absent when nobody waits.
                let watchers = machine::watches_for_process(&row.process_id);
                if !watchers.is_empty() {
                    out.insert("watchers".into(), Value::Array(watchers));
                }
            }
            Value::Object(out)
        };
        running.iter().map(|r| shown(r, true)).chain(recent.iter().map(|r| shown(r, false))).collect()
    }

    fn settle_if_owed(&self, row: &ScriptProcess, session_key: &str) {
        self.commands().settle_wake_read_in_turn(&row.process_id, session_key);
    }
}

fn slice_of(row: &ScriptProcess, offset: u64) -> log_buffer::LogSlice {
    let pending = if row.pending_line.is_empty() { &row.follow_pending } else { &row.pending_line };
    let buffer = log_buffer::LogBuffer {
        output: row.output.clone(),
        output_bytes: row.output_bytes as usize,
        dropped_lines: row.dropped_lines as usize,
        pending_line: pending.clone(),
    };
    log_buffer::slice_from_cursor(&buffer, offset as usize)
}

fn status_word(status: Status) -> &'static str {
    match status {
        Status::Running => "running",
        Status::Done => "done",
        Status::Error => "error",
    }
}

fn cap_stop(row: &ScriptProcess) -> Option<u64> {
    row.cmd.as_ref().filter(|c| c.timed_out == Some(true)).and_then(|c| c.cap_minutes).filter(|m| *m > 0)
}

/// The chunk of log the client has not seen, with an absolute cursor.
fn output_payload(row: &ScriptProcess, offset: u64) -> Value {
    let slice = slice_of(row, offset);
    let mut out = Map::new();
    out.insert("output".into(), json!(slice.output));
    out.insert("offset".into(), json!(slice.offset));
    out.insert("pending".into(), json!(slice.pending));
    out.insert("truncatedLines".into(), json!(slice.truncated_lines));
    out.insert("done".into(), json!(row.status != Status::Running));
    out.insert("status".into(), json!(status_word(row.status)));
    if let Some(code) = row.exit_code {
        out.insert("exitCode".into(), json!(code));
    }
    out.insert("startedAt".into(), json!(row.started_at));
    if let Some(minutes) = cap_stop(row) {
        out.insert("capStopMinutes".into(), json!(minutes));
    }
    // What an empty log is waiting for.
    if let Some(follow) = row.cmd.as_ref().and_then(|c| c.follow.as_ref()) {
        out.insert("follows".into(), json!(follow.path));
    }
    if let Some(why) = row.cmd.as_ref().and_then(|c| c.unfollowed.as_ref()) {
        out.insert("unfollowed".into(), why.clone());
    }
    Value::Object(out)
}

/// `detectScripts`, through the files area: the folder asked is the only one it
/// may read here.
fn detect_scripts(project_path: &str) -> Value {
    struct Only(PathBuf);
    impl topics_server_files::Host for Only {
        fn project_dirs(&self, _fresh: bool) -> Vec<PathBuf> {
            vec![self.0.clone()]
        }
        fn backups_dir(&self) -> PathBuf {
            PathBuf::new()
        }
        fn uploads_dir(&self) -> PathBuf {
            PathBuf::new()
        }
        fn app_data_dir(&self) -> PathBuf {
            PathBuf::new()
        }
        fn media_dirs(&self) -> Vec<PathBuf> {
            Vec::new()
        }
    }
    let Ok(real) = paths::real(Path::new(project_path)) else { return Value::Null };
    let request = topics_server_files::Request {
        method: "GET".into(),
        path: "/api/files/package-scripts".into(),
        query: vec![("path".into(), project_path.to_string())],
        headers: Vec::new(),
        body: topics_server_files::Body::Bytes(Vec::new()),
    };
    topics_server_files::handle(&Only(real), &request)
        .filter(|r| r.status == 200)
        .and_then(|r| serde_json::from_slice(&r.body).ok())
        .unwrap_or(Value::Null)
}

/// `resolveScript`: by id, else by name.
fn resolve_script<'a>(detected: &'a Value, key: &str) -> Option<&'a Value> {
    let scripts = detected["scripts"].as_array()?;
    scripts.iter().find(|s| s["id"] == key).or_else(|| scripts.iter().find(|s| s["name"] == key))
}

fn started_json(started: &Started) -> Value {
    json!({ "processId": started.process_id, "scriptName": started.script_name, "pid": started.pid, "startedAt": started.started_at })
}

fn start_script(state: &State, project_path: &str, script: &str, tty: bool, owner: Option<CardRun>) -> Result<Started, String> {
    let detected = detect_scripts(project_path);
    let Some(found) = resolve_script(&detected, script) else {
        return Err(format!("Script \"{script}\" non trovato in questo progetto")); // allow-italian: Bun's answer
    };
    let argv = found["argv"].as_array().map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
    let mut extra: Vec<(String, String)> = [("FORCE_COLOR", "0"), ("NO_COLOR", "1"), ("HOST", "0.0.0.0"), ("NODE_ENV", "development"), ("npm_config_yes", "true")]
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    if let Some(port) = state.worktree_port(project_path) {
        extra.push(("TOPICS_PORT".into(), port.to_string()));
    }
    let base = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)));
    let start = StartScript {
        project_path: project_path.to_string(),
        name: found["name"].as_str().unwrap_or(script).to_string(),
        argv,
        env: augment_env(base, extra),
        tty,
        owner,
    };
    state.commands().start_script(start).map_err(|e| e.to_string())
}

/// `POST /api/scripts/run`: the UI's button.
async fn run_script(state: State, ctx: Ctx, headers: HeaderMap, bytes: Bytes) -> Response {
    let body = body_of(&bytes);
    let (Some(project), Some(script)) = (truthy_text(&body["projectPath"]), truthy_text(&body["scriptName"])) else {
        return failed(400, "projectPath and scriptName required");
    };
    let tty = body["tty"] != Value::Bool(false);
    // An agent with its token is not a paired device naming folders.
    let outsider = ctx.caller.device.is_some() && !agent_auth_ok(&headers_of(&headers), &dirs::topics_home().to_string_lossy());
    blocking(move || {
        if outsider && !crate::wire::files::device_may_name(&state.app, &project) {
            return failed(400, "path must be inside a known project");
        }
        match start_script(&state, &project, &script, tty, None) {
            Ok(started) => Reply::json(started_json(&started)),
            Err(why) => failed(500, format!("Failed to spawn: {why}")),
        }
    })
    .await
}

/// The machine's `pre-tool` hooks judge a command here, for every harness.
fn judge(session: &str, cwd: &str, tool: &str, input: Value) -> Verdict {
    pre_tool(&dirs::topics_home().join("hooks.json"), session, cwd, tool, input)
}

/// What the `pre-tool` hooks see of a `run_command`: the command and the name the
/// agent gave it, empty when none (a name guard judges it).
fn run_command_input(command: &str, body: &Value) -> Value {
    json!({ "command": command, "description": body["description"].as_str().unwrap_or_default() })
}

/// `POST /api/sessions/:sessionKey/scripts/run`: the MCP bridge. Only a script
/// the project declares.
async fn run_session_script(state: State, session: String, bytes: Bytes) -> Response {
    let body = body_of(&bytes);
    let Some(script) = body["scriptName"].as_str().filter(|s| !s.is_empty()).map(str::to_string) else {
        return failed(400, "scriptName (string) is required");
    };
    let tty = body["tty"] != Value::Bool(false);
    blocking(move || {
        let project = match state.session_cwd(&session) {
            Ok(path) => path,
            Err(refusal) => return refusal,
        };
        let detected = detect_scripts(&project);
        if detected["found"].as_array().is_none_or(Vec::is_empty) {
            let looked = detected["looked"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ")).unwrap_or_default();
            return failed(400, format!("No script manifest in {project} (looked at: {looked})"));
        }
        if resolve_script(&detected, &script).is_none() {
            let available: Vec<Value> = detected["scripts"].as_array().map(|a| a.iter().map(|s| s["id"].clone()).collect()).unwrap_or_default();
            return Reply::json_status(400, json!({ "error": format!("The script \"{script}\" is not declared in this project"), "available": available }));
        }
        if let Some(reason) = judge(&session, &project, "run_script", json!({ "script": script })).veto {
            return failed(403, reason);
        }
        let topic = state.topic(&session).map(|t| t.id);
        let card = state.read(|db| card_id_for_topic(db, topic.as_deref())).flatten();
        let owner = card.map(|card_id| CardRun { session_key: session.clone(), card_id, topic_id: topic.clone() });
        match start_script(&state, &project, &script, tty, owner) {
            Ok(started) => {
                // The agent's chat owns it: a dev server shows there as a server.
                state.commands().set_agent_run(&started.process_id, AgentRun { session_key: session.clone(), topic_id: topic });
                Reply::json(started_json(&started))
            }
            Err(why) => failed(500, format!("Failed to spawn: {why}")),
        }
    })
    .await
}

/// `POST /api/sessions/:sessionKey/commands/run`: `run_command`.
async fn run_command(state: State, session: String, bytes: Bytes) -> Response {
    let body = body_of(&bytes);
    let command = body["command"].as_str().map(|c| c.trim().to_string()).unwrap_or_default();
    if command.is_empty() {
        return failed(400, "command (non-empty string) is required");
    }
    blocking(move || {
        let root = match state.session_cwd(&session) {
            Ok(path) => path,
            Err(refusal) => return refusal,
        };
        let Some(cwd) = confine_command_cwd(Path::new(&root), body.get("cwd")) else {
            return failed(400, format!("cwd must be an existing directory inside {root}"));
        };
        let cwd = cwd.to_string_lossy().into_owned();
        let verdict = judge(&session, &cwd, "run_command", run_command_input(&command, &body));
        if let Some(reason) = verdict.veto {
            return failed(403, reason);
        }
        // A rewrite of the command is what runs.
        let rewritten = verdict.updated_input.as_ref().and_then(|i| i["command"].as_str()).filter(|c| !c.trim().is_empty()).map(str::to_string);
        let command = rewritten.unwrap_or(command);
        // The refusals `Bash` has, on what really starts and where.
        let production = super::refusal::production_root(&state.root);
        if let Some(reason) = state.read(|db| super::refusal::command_start_refusal(db, &session, &command, &cwd, production)).flatten() {
            return failed(403, reason);
        }
        let input = StartCommand {
            project_path: root,
            cwd,
            command,
            description: body["description"].as_str().map(str::to_string),
            topic_id: state.topic(&session).map(|t| t.id),
            session_key: session,
            wake: body["wake"] != Value::Bool(false),
            origin: None,
            extra_env: Vec::new(),
            stdin: None,
        };
        match state.own.read_blocking(|db| Ok(state.commands().start_command_process(db, input))) {
            Ok(Ok(Some(s))) => Reply::json(json!({ "processId": s.process_id, "scriptName": s.script_name, "pid": s.pid, "startedAt": s.started_at, "wake": s.wake })),
            Ok(Ok(None)) => failed(501, "run_command needs a POSIX shell, and this system has none"),
            Ok(Err(why)) => failed(500, format!("Failed to spawn: {why}")),
            Err(why) => failed(500, format!("Failed to spawn: {why}")),
        }
    })
    .await
}

struct LostFiles;

impl CommandFilesPort for LostFiles {
    fn read_exit_code(&self, exit_path: &str) -> Option<i64> {
        read_exit_code(Path::new(exit_path))
    }

    fn ended_while_away(&self, exit_path: &str, log_path: &str, started_at: &str) -> String {
        ended_while_away(Path::new(exit_path), Path::new(log_path), started_at).unwrap_or_else(|| started_at.to_string())
    }

    fn read_file_end(&self, path: &str, max_bytes: usize) -> Option<String> {
        read_file_end(Path::new(path), max_bytes as u64).map(|(text, _)| text)
    }
}

fn guest(ctx: &Ctx) -> Option<Response> {
    (ctx.caller.role == Some(Role::Guest)).then(|| Reply::json_status(403, json!({ "error": "guest_forbidden", "code": "guest_forbidden" })))
}

/// The texts of a reply as the chat draws them.
fn reply_texts(content: Option<String>, blocks: Option<String>) -> Vec<String> {
    let mut texts = vec![content.unwrap_or_default()];
    if let Some(Value::Array(list)) = blocks.and_then(|b| serde_json::from_str::<Value>(&b).ok()) {
        texts.extend(list.iter().filter(|b| b["kind"] == "text").filter_map(|b| b["text"].as_str().map(str::to_string)));
    }
    texts
}

/// `agentWorkspaceForSession`: where the agent's Bash runs.
fn agent_workspace(state: &State, session: &str) -> String {
    let own = state.topic(session).and_then(|t| state.topic_cwd(&t)).filter(|p| Path::new(p).exists());
    own.or_else(|| std::env::var("CLAUDE_CODE_WORKSPACE").ok().filter(|v| !v.is_empty()))
        .or_else(|| std::env::var("HOME").ok().filter(|v| !v.is_empty()))
        .unwrap_or_else(|| "/tmp".into())
}

/// `GET .../command-runs`: a run the registry lost is closed from its files.
async fn command_runs_list(ctx: Ctx, state: State, session: String, query: Option<String>, headers: HeaderMap) -> Response {
    if let Some(refusal) = guest(&ctx) {
        return refusal;
    }
    let Some(message) = query_of(query).remove("messageId").filter(|m| !m.is_empty()) else { return failed(400, "messageId is required") };
    blocking(move || {
        let runs = || state.read(|db| latest_runs(db, &session, &message));
        let Some(Ok(listed)) = runs() else { return failed(500, "command runs are not readable") };
        for run in listed.iter().filter(|r| r.status == "running") {
            match state.commands().row(&run.run_id) {
                Some(row) if row.status == Status::Running => {}
                Some(_) => state.commands().settle_person_run(&run.run_id),
                None => close_lost(&state, &run.run_id, &run.started_at),
            }
        }
        match runs() {
            Some(Ok(listed)) => Reply::json(json!({ "runs": listed.iter().map(|run| listed_run(&state, &headers, run)).collect::<Vec<_>>() })),
            _ => failed(500, "command runs are not readable"),
        }
    })
    .await
}

/// A run as the chat reads it, with its question while it waits for one.
fn listed_run(state: &State, headers: &HeaderMap, run: &CommandRun) -> Value {
    let mut out = json!(run);
    if run.status == "running" {
        password::decorate(&state.fleet, headers, &run.run_id, &mut out);
    } else if run.status == "error" && password::wants_admin(&run.command) && !password::available() {
        // Said in words under the run: here the terminal is the way.
        out["passwordUnavailable"] = json!(true);
    }
    out
}

/// `POST .../command-runs/:runId/password`: the answer to the field.
async fn command_password(ctx: Ctx, state: State, (session, run): (String, String), headers: HeaderMap, target: String, bytes: Bytes) -> Response {
    if let Some(refusal) = guest(&ctx) {
        return refusal;
    }
    blocking(move || {
        let (status, body) = password::answer(&state.app, &state.fleet, &ctx, &headers, &target, &bytes, &session, &run);
        Reply::json_status(status, body)
    })
    .await
}

/// `POST .../command-runs/:runId/confirm`: the passkey of the phone.
async fn command_confirm(ctx: Ctx, state: State, (session, run): (String, String), headers: HeaderMap, bytes: Bytes) -> Response {
    if let Some(refusal) = guest(&ctx) {
        return refusal;
    }
    blocking(move || {
        let (status, body) = password::confirm(&state.app, &state.fleet, &ctx, &headers, &bytes, &session, &run);
        Reply::json_status(status, body)
    })
    .await
}

fn close_lost(state: &State, run_id: &str, started_at: &str) {
    let text = |p: PathBuf| p.to_string_lossy().into_owned();
    let lost = command_runs::LostRun {
        process_id: run_id.to_string(),
        started_at: started_at.to_string(),
        exit_path: text(state.commands().exit_path(run_id)),
        log_path: text(state.commands().log_path(run_id)),
    };
    let ctx = state.host().ctx.clone();
    let mut book = std::mem::take(&mut *guard(&state.host().runs));
    let done = block(&state.host().handle, state.host().ctx.db.write(move |db| {
        book.close_lost_run(db, &Frames(&ctx), &LostFiles, &lost, js::now_ms());
        Ok(book)
    }));
    if let Some(Ok(book)) = done {
        *guard(&state.host().runs) = book;
    }
}

/// `POST .../command-runs`: a person runs a command the agent wrote.
async fn command_run(ctx: Ctx, state: State, session: String, headers: HeaderMap, target: String, bytes: Bytes) -> Response {
    if let Some(refusal) = guest(&ctx) {
        return refusal;
    }
    let no_shell = || Reply::json_status(501, json!({ "error": "Running a command needs a POSIX shell, and this system has none", "code": "no_shell" }));
    if !has_command_shell(Platform::current()) {
        return no_shell();
    }
    let body = body_of(&bytes);
    let command = body["command"].as_str().unwrap_or_default().to_string();
    if command.trim().is_empty() {
        return failed(400, "command (non-empty string) is required");
    }
    let Some(block_key) = body["blockKey"].as_f64().filter(|n| *n >= 0.0 && n.fract() == 0.0 && *n <= 9_007_199_254_740_991.0) else {
        return failed(400, "blockKey (non-negative integer) is required");
    };
    let message = body["messageId"].as_str().unwrap_or_default().to_string();
    let device = ctx.caller.device.clone();
    let key = body["askKey"].as_str().unwrap_or_default().to_string();
    blocking(move || {
        let found = state.read(|db| {
            use topics_server_chat::turn::shared_message_blob::decode_col;
            db.query_row("SELECT session_key, role, partial, content, blocks FROM messages WHERE id = ?", [&message], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<i64>>(2)?, decode_col(r.get_ref(3)?).ok().flatten(), decode_col(r.get_ref(4)?).ok().flatten()))
            })
            .ok()
        });
        let Some((_, _, partial, content, blocks)) = found.flatten().filter(|(owner, role, ..)| !message.is_empty() && *owner == session && role == "assistant") else {
            return Reply::json_status(404, json!({ "error": "No reply of the agent with this id in this session", "code": "message_not_found" }));
        };
        if partial.is_some_and(|p| p != 0) {
            return Reply::json_status(409, json!({ "error": "The reply is still being written", "code": "message_partial" }));
        }
        let texts = reply_texts(content, blocks);
        if is_command_cut(&command, &texts) {
            return Reply::json_status(409, json!({ "error": "The command was cut off inside its code block", "code": "command_cut" }));
        }
        let cwd = agent_workspace(&state, &session);
        let topic_id = state.topic(&session).map(|t| t.id);
        // Administrator rights only for a command the reply holds, to the character.
        let about = is_command_in_reply(&command, &texts).then(|| password::About { session: session.clone(), message: message.clone(), topic: topic_id.clone() });
        let prepared = about.map(|about| password::prepare(&state.app, &state.fleet, &ctx, &headers, &target, &bytes, about, &cwd, &command, &key));
        let mut admin = match prepared.transpose() {
            Ok(admin) => admin.flatten(),
            Err((status, refusal)) => return Reply::json_status(status, refusal),
        };
        let input = StartCommand {
            project_path: cwd.clone(),
            cwd: cwd.clone(),
            command: admin.as_ref().and_then(|a| a.command.clone()).unwrap_or_else(|| command.clone()),
            extra_env: admin.as_ref().map(|a| a.env.clone()).unwrap_or_default(),
            stdin: admin.as_mut().and_then(|a| a.stdin.take()),
            // The panel names the person's command, not what stands in for it on a Mac.
            description: admin.as_ref().and_then(|a| a.command.as_ref()).map(|_| command.clone()),
            topic_id,
            session_key: session.clone(),
            origin: Some("person".into()),
            ..Default::default()
        };
        let abandon = |admin: Option<password::Prepared>| {
            if let Some(admin) = admin {
                admin.abandon();
            }
        };
        let started = match state.own.read_blocking(|db| Ok(state.commands().start_command_process(db, input))) {
            Ok(Ok(Some(started))) => started,
            Ok(Ok(None)) => {
                abandon(admin);
                return no_shell();
            }
            Ok(Err(why)) => {
                abandon(admin);
                return failed(500, format!("Failed to spawn: {why}"));
            }
            Err(why) => {
                abandon(admin);
                return failed(500, format!("Failed to spawn: {why}"));
            }
        };
        // Right after the spawn: the process cannot have closed its row before the row exists.
        let row = command_runs::NewRun {
            id: started.process_id.clone(),
            session_key: session.clone(),
            message_id: message.clone(),
            block_key: block_key as i64,
            command,
            cwd: cwd.clone(),
            started_at: started.started_at.clone(),
            author_device_id: device,
        };
        let written = block(&state.host().handle, state.host().ctx.db.write(move |db| {
            command_runs::insert_run(db, &row)?;
            Ok(())
        }));
        if !matches!(written, Some(Ok(()))) {
            // A command nobody can see under its block is not left running.
            state.commands().kill_script(&started.process_id);
            abandon(admin);
            return failed(500, "Failed to spawn: the run could not be recorded");
        }
        if let Some(admin) = admin {
            admin.started(&state.app, &state.fleet, &started.process_id, u32::try_from(started.pid).unwrap_or(0));
        }
        state.host().ctx.events.publish(json!({ "type": "command-run:updated", "sessionKey": session, "messageId": message, "runId": started.process_id, "status": "running" }));
        Reply::json(json!({ "runId": started.process_id, "processId": started.process_id, "cwd": cwd, "startedAt": started.started_at }))
    })
    .await
}

/// `GET /api/scripts`; per-process ports with `?ports=1`.
async fn list_scripts(state: State, query: Option<String>) -> Response {
    let with_ports = query_of(query).get("ports").is_some_and(|p| p == "1");
    if with_ports {
        // Somebody looks at the panel: the detection goes back to full cadence.
        state.fleet.interested_until.store(js::now_ms() + VIEW_OPEN_MS, Ordering::Relaxed);
        state.fleet.detect_now.notify_one();
    }
    blocking(move || {
        if let Some((data, at, ports)) = state.commands().cached_response() {
            if js::now_ms() - at < SCRIPTS_CACHE_MS && (ports || !with_ports) {
                return Reply::json(data);
            }
        }
        let data = json!({ "scripts": state.scripts(None, with_ports) });
        state.commands().set_cached_response(Some((data.clone(), js::now_ms(), with_ports)));
        Reply::json(data)
    })
    .await
}

fn row_or_404(state: &State, id: &str) -> Result<ScriptProcess, Response> {
    state.commands().load_registry();
    state.commands().row(id).ok_or_else(|| failed(404, "Process not found"))
}

async fn script_output(state: State, id: String, query: Option<String>) -> Response {
    let offset = offset_of(&query_of(query));
    blocking(move || match row_or_404(&state, &id) {
        Ok(row) => Reply::json(output_payload(&row, offset)),
        Err(refusal) => refusal,
    })
    .await
}

async fn script_end(state: State, id: String) -> Response {
    blocking(move || {
        state.commands().load_registry();
        let end = state.commands().row(&id).map(|row| Commands::end_of_row(&row)).or_else(|| state.commands().forgotten_end(&id));
        end.map_or_else(|| failed(404, "Process not found"), |end| Reply::json(ForgottenEnd { owner: None, ..end }))
    })
    .await
}

fn kill(state: &State, id: &str, how: &str) -> Response {
    if state.commands().kill_script(id) {
        Reply::json(json!({ "ok": true }))
    } else {
        // An explicit no is better than an ok that stops nothing.
        Reply::json_status(409, json!({ "error": "shell_pid_unknown", "message": how }))
    }
}

fn running(state: &State, id: &str) -> Option<ScriptProcess> {
    state.commands().load_registry();
    state.commands().row(id).filter(|r| r.status == Status::Running)
}

async fn stop_script(state: State, id: String) -> Response {
    blocking(move || match running(&state, &id) {
        Some(_) => kill(&state, &id, "Process not located yet: stop it from the chat with KillShell."),
        None => failed(404, "Process not found or already stopped"),
    })
    .await
}

/// An agent sees only its project's processes, never a person's or a job's.
fn mine(row: Option<ScriptProcess>, project: &str) -> Option<ScriptProcess> {
    row.filter(|r| r.project_path == project && !r.is_person_run() && !r.is_job_run())
}

async fn session_scripts(state: State, session: String) -> Response {
    blocking(move || match state.session_cwd(&session) {
        Ok(project) => Reply::json(json!({ "scripts": state.scripts(Some(&project), true), "portsInUse": state.ports_in_use() })),
        Err(refusal) => refusal,
    })
    .await
}

async fn session_output(state: State, session: String, id: String, query: Option<String>) -> Response {
    let offset = offset_of(&query_of(query));
    blocking(move || {
        let project = match state.session_cwd(&session) {
            Ok(path) => path,
            Err(refusal) => return refusal,
        };
        state.commands().load_registry();
        let row = state.commands().row(&id).or_else(|| state.commands().recalled_row(&id));
        let Some(row) = mine(row, &project) else { return failed(404, "Process not found in this project") };
        // Bun settles the wake here when a turn of the session is live; which
        // turns are live is the chat's knowledge, so the wake stays owed.
        Reply::json(output_payload(&row, offset))
    })
    .await
}

/// Closes the watch however the wait ends, a caller gone included.
struct Waiting {
    watch: Option<machine::OpenWatchHandle>,
    fleet: Arc<Fleet>,
}

impl Drop for Waiting {
    fn drop(&mut self) {
        self.watch.take();
        self.fleet.commands.set_cached_response(None);
        self.fleet.commands.broadcast_scripts_update();
    }
}

/// `GET .../scripts/:id/wait`: held open until the process ends, a line matches
/// `until`, or `timeout_ms` passes. A timeout is an answer, not an error.
async fn session_wait(state: State, session: String, id: String, query: Option<String>) -> Response {
    let mut query = query_of(query);
    let offset = offset_of(&query);
    let timeout = machine::clamp_wait_timeout(&query.remove("timeout_ms").map_or_else(|| json!(machine::WAIT_DEFAULT_TIMEOUT_MS), Value::String));
    let pattern = query.remove("until");
    let (lookup, key) = (state.clone(), session.clone());
    let found = tokio::task::spawn_blocking(move || {
        let project = lookup.session_cwd(&key)?;
        lookup.commands().load_registry();
        // An agent's only handle on its own shell is the shell id.
        let (commands, shell_key) = (lookup.commands(), shell_process_key(&key, &id));
        let row = commands.row(&id).or_else(|| commands.row(&shell_key)).or_else(|| commands.recalled_row(&id)).or_else(|| commands.recalled_row(&shell_key));
        let row = mine(row, &project).ok_or_else(|| failed(404, "Process not found in this project"))?;
        let label = lookup.topic(&key).and_then(|t| t.name).filter(|n| !n.is_empty()).unwrap_or_else(|| key.clone());
        Ok::<_, Response>((row, label))
    })
    .await;
    let (row, label) = match found {
        Ok(Ok(found)) => found,
        Ok(Err(refusal)) => return refusal,
        Err(error) => return failed(500, error),
    };
    let until = match machine::compile_until(&pattern.clone().map_or(Value::Null, Value::String)) {
        Ok(until) => until,
        Err(why) => return failed(400, why),
    };
    let watch = machine::open_watch(&row.process_id, &label, pattern.as_deref().filter(|_| until.is_some()), Some(&session), timeout, None);
    let waiting = Waiting { watch: Some(watch), fleet: state.fleet.clone() };
    state.commands().set_cached_response(None);
    state.commands().broadcast_scripts_update();
    let commands = state.fleet.commands.clone();
    let mut last = row.clone();
    let read = move |cursor: u64| {
        // A row the recent list dropped has ended: read as it was last seen, it would run for ever.
        if let Some(now) = commands.row(&last.process_id).or_else(|| commands.recalled_row(&last.process_id)) {
            last = now;
        }
        let slice = slice_of(&last, cursor);
        machine::WaitSlice {
            output: slice.output,
            pending: Some(slice.pending),
            offset: slice.offset as u64,
            done: last.status != Status::Running,
            status: status_word(last.status).into(),
            exit_code: last.exit_code,
            truncated_lines: slice.truncated_lines as u64,
        }
    };
    let outcome = machine::await_process(read, offset, until.as_ref(), timeout, machine::WAIT_POLL_MS, &mut machine::WallClock).await;
    let end = state.commands().row(&row.process_id).or_else(|| state.commands().recalled_row(&row.process_id)).unwrap_or(row);
    let answer = blocking(move || {
        // The turn is live while its watch is open.
        if outcome.status != "running" && machine::is_watched_by_session(&end.process_id, &session) {
            state.settle_if_owed(&end, &session);
        }
        let mut out = match outcome.to_json() {
            Value::Object(map) => map,
            _ => Map::new(),
        };
        out.insert("processId".into(), json!(end.process_id));
        out.insert("scriptName".into(), json!(end.script_name));
        if let Some(minutes) = cap_stop(&end) {
            out.insert("capStopMinutes".into(), json!(minutes));
        }
        Reply::json(Value::Object(out))
    })
    .await;
    drop(waiting);
    answer
}

async fn session_stop(state: State, session: String, id: String) -> Response {
    blocking(move || {
        let project = match state.session_cwd(&session) {
            Ok(path) => path,
            Err(refusal) => return refusal,
        };
        match mine(running(&state, &id), &project) {
            Some(_) => kill(&state, &id, "Process not located yet: use KillShell on the shell id."),
            None => failed(404, "Process not found in this project or already stopped"),
        }
    })
    .await
}

/// `GET /api/processes`: a chat's own `run_command` processes. No provider of
/// this server lists sub-agent sessions, as none of Bun's does.
async fn topic_processes(state: State, query: Option<String>) -> Response {
    let Some(topic) = query_of(query).remove("topicId").filter(|t| !t.is_empty()) else { return failed(400, "topicId parameter required") };
    blocking(move || {
        if state.read(|db| is_global_orchestrator_topic(db, &topic)).unwrap_or(false) {
            return Reply::json_status(403, json!({ "error": "the global coordinator cannot enumerate generic processes", "code": "orchestrator_topic_invariant" }));
        }
        let (running, recent) = state.commands().listed_rows(None);
        let rows: Vec<_> = running.iter().chain(recent.iter()).map(loops::service_row).collect();
        let listen = |id: &str| -> Option<Vec<ListenAddress>> { guard(&state.host().listen).get(id).cloned() };
        Reply::json(command_services::command_processes_of(&rows, &topic, &listen))
    })
    .await
}

pub(super) fn router(app: &Arc<App>, fleet: Arc<Fleet>, own: Db) -> Router<Ctx> {
    let state = State { fleet, own, port: app.port, root: app.root.clone(), app: app.clone() };
    macro_rules! route {
        (|$s:ident $(, $arg:ident : $kind:ty)*| $body:expr) => {{
            let s = state.clone();
            move |$($arg: $kind),*| {
                let $s = s.clone();
                async move { $body.await }
            }
        }};
    }
    Router::new()
        .route("/api/scripts/run", post(route!(|s, ctx: Ctx, h: HeaderMap, bytes: Bytes| run_script(s, ctx, h, bytes))))
        .route("/api/scripts", get(route!(|s, q: RawQuery| list_scripts(s, q.0))))
        .route("/api/scripts/{id}/output", get(route!(|s, p: Segments<String>, q: RawQuery| script_output(s, p.0, q.0))))
        .route("/api/scripts/{id}/end", get(route!(|s, p: Segments<String>| script_end(s, p.0))))
        .route("/api/scripts/{id}/stop", post(route!(|s, p: Segments<String>| stop_script(s, p.0))))
        .route("/api/sessions/{sessionKey}/scripts", get(route!(|s, p: Segments<String>| session_scripts(s, p.0))))
        .route("/api/sessions/{sessionKey}/scripts/run", post(route!(|s, p: Segments<String>, bytes: Bytes| run_session_script(s, p.0, bytes))))
        .route("/api/sessions/{sessionKey}/scripts/{id}/output", get(route!(|s, p: Segments<(String, String)>, q: RawQuery| session_output(s, p.0 .0, p.0 .1, q.0))))
        .route("/api/sessions/{sessionKey}/scripts/{id}/wait", get(route!(|s, p: Segments<(String, String)>, q: RawQuery| session_wait(s, p.0 .0, p.0 .1, q.0))))
        .route("/api/sessions/{sessionKey}/scripts/{id}/stop", post(route!(|s, p: Segments<(String, String)>| session_stop(s, p.0 .0, p.0 .1))))
        .route("/api/sessions/{sessionKey}/commands/run", post(route!(|s, p: Segments<String>, bytes: Bytes| run_command(s, p.0, bytes))))
        .route(
            "/api/sessions/{sessionKey}/command-runs",
            get(route!(|s, ctx: Ctx, p: Segments<String>, q: RawQuery, h: HeaderMap| command_runs_list(ctx, s, p.0, q.0, h)))
                .post(route!(|s, ctx: Ctx, p: Segments<String>, u: Uri, h: HeaderMap, bytes: Bytes| command_run(ctx, s, p.0, h, u.path().to_string(), bytes))),
        )
        .route(
            "/api/sessions/{sessionKey}/command-runs/{runId}/password",
            post(route!(|s, ctx: Ctx, p: Segments<(String, String)>, u: Uri, h: HeaderMap, bytes: Bytes| command_password(ctx, s, p.0, h, u.path().to_string(), bytes))),
        )
        .route(
            "/api/sessions/{sessionKey}/command-runs/{runId}/confirm",
            post(route!(|s, ctx: Ctx, p: Segments<(String, String)>, h: HeaderMap, bytes: Bytes| command_confirm(ctx, s, p.0, h, bytes))),
        )
        .route("/api/processes", get(route!(|s, q: RawQuery| topic_processes(s, q.0))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_pre_tool_input_of_run_command_carries_the_description() {
        let named = json!({ "description": "Say hi" });
        assert_eq!(run_command_input("echo hi", &named), json!({ "command": "echo hi", "description": "Say hi" }));
        assert_eq!(run_command_input("echo hi", &json!({})), json!({ "command": "echo hi", "description": "" }));
    }
}
