//! `server/routes/terminal.ts`, the routes of the terminals. The sub-agent routes
//! and the live terminals are another crate's, over [`crate::api::TerminalPort`].

use std::sync::atomic::Ordering;
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::{Extension, Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::middleware::Next;
use axum::response::Response;
use axum::routing::{delete, get, post};
use axum::Router;
use serde_json::{json, Value};
use topics_gate::Headers;
use topics_server_agents_around::machine::broad_cwd::is_client_project_path_accepted;
use topics_server_agents_around::terminals::terminal_bridge_send::resolve_terminal_send;
use topics_server_agents_around::terminals::terminal_screen::screen_to_text;
use topics_server_chat_api::terminal::session_create::SessionRequest;
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{dirs, js, Caller, Ctx, Reply};
use topics_server_shared::server::{agent_auth, agent_workspace, client_project_path::CLIENT_PROJECT_PATH_ERROR};

use super::reconcile::request_of;
use super::{host, lock, socket, Terminals, TerminalSession};

const ROSTER_RECONCILED_HEADER: &str = "x-roster-reconciled";

type App = State<Arc<Terminals>>;
type Who = Option<Extension<Caller>>;

pub(super) fn router(terminals: Arc<Terminals>) -> Router<Ctx> {
    let session = "/api/terminal/sessions/{id}";
    Router::new()
        .route("/api/terminal", get(no_root))
        .route("/api/terminal/sessions", get(list).post(create))
        .route("/api/terminal/create", post(create))
        .route("/api/terminal/sessions/dormant", get(dormant))
        .route(&format!("{session}/buffer"), get(buffer))
        .route(&format!("{session}/screen"), get(screen))
        .route(&format!("{session}/send"), post(send))
        .route(&format!("{session}/resize"), post(resize))
        .route(&format!("{session}/revive"), post(revive))
        .route(&format!("{session}/reload"), post(reload))
        .route(session, delete(remove).patch(rename))
        .route("/api/terminal/{id}/resize", post(resize))
        .route("/api/terminal/{id}", delete(remove))
        .route("/ws/terminal/{id}", get(socket::upgrade))
        .route_layer(axum::middleware::from_fn_with_state(terminals.clone(), doors))
        .route("/api/topics/{id}/environment", get(environment))
        .with_state(terminals)
}

/// `isRosterDependentRoute`: these decide "does it exist?" on the in-memory map.
fn roster_dependent(path: &str, method: &Method) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    let terminal = parts.len() >= 4 && parts[1] == "api" && parts[2] == "terminal";
    if !terminal {
        return false;
    }
    let tail = parts[parts.len() - 1];
    let under_sessions = parts.len() == 6 && parts[3] == "sessions";
    if method == Method::POST && ((under_sessions && matches!(tail, "send" | "resize" | "reload")) || (parts.len() == 5 && tail == "resize")) {
        return true;
    }
    let by_id = (parts.len() == 5 && parts[3] == "sessions") || (parts.len() == 4 && parts[3] != "sessions");
    ((method == Method::DELETE || method == Method::PATCH) && parts.len() == 5 && by_id) || (method == Method::DELETE && parts.len() == 4 && by_id)
}

/// What stands before every terminal route: the standalone bundle and the boot window.
async fn doors(State(t): App, req: Request<Body>, next: Next) -> Response {
    let path = req.uri().path();
    if t.disabled() && path.starts_with("/api/") {
        return Reply::json_status(503, json!({ "error": "terminals not available in standalone mode", "code": "pty-bridge-unavailable" }));
    }
    if !t.reconciled.load(Ordering::SeqCst) && roster_dependent(path, req.method()) {
        // Said once, at the end of the window: not one line per request.
        t.warming.fetch_add(1, Ordering::SeqCst);
        let mut response = Reply::json_status(503, json!({ "error": "terminal roster is still reconciling", "code": "terminal-roster-warming" }));
        response.headers_mut().remove(header::CACHE_CONTROL);
        response.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
        return response;
    }
    next.run(req).await
}

fn agent_ok(headers: &HeaderMap) -> bool {
    let headers = Headers::from_wire(headers.iter().map(|(name, value)| (name.as_str(), value.as_bytes())));
    agent_auth::agent_auth_ok(&headers, &dirs::topics_home().to_string_lossy())
}

fn unauthorized() -> Response {
    Reply::error(401, "unauthorized")
}

fn not_found() -> Response {
    Reply::error(404, "Terminal session not found")
}

/// `readJSON`: `Null` for what is not JSON.
fn body_of(bytes: &Bytes) -> Value {
    serde_json::from_slice(bytes).unwrap_or(Value::Null)
}

/// A string that is set and not empty.
fn filled(value: &Value) -> Option<String> {
    value.as_str().filter(|s| !s.is_empty()).map(str::to_string)
}

/// `JSON.parse` followed by JavaScript's `||`: zero and what is not a number are unset.
fn side_of(value: &Value) -> Option<u16> {
    value.as_f64().filter(|n| *n >= 1.0 && *n <= f64::from(u16::MAX)).map(|n| n as u16)
}

async fn no_root() -> Response {
    let mut response = Response::new(Body::from("Not Found"));
    *response.status_mut() = StatusCode::NOT_FOUND;
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain;charset=utf-8"));
    response
}

async fn list(State(t): App, Query(query): Query<Vec<(String, String)>>) -> Response {
    // Lazy sweep of dormant SHELLS older than an hour: a dormant agent row stays revivable.
    if let Err(error) = t.execute("DELETE FROM terminal_sessions WHERE status = 'dormant' AND claude_session_id IS NULL AND type = 'shell' AND datetime(created_at) < datetime('now', '-1 hour')", Vec::new()) {
        eprintln!("[Terminal] terminal_sessions: sweeping dormant shells older than 1h failed: {error}");
    }
    let topic = query.iter().find(|(k, _)| k == "topicId").map(|(_, v)| v.as_str()).filter(|v| !v.is_empty());
    let mut response = Reply::json(t.roster(topic));
    if t.reconciled.load(Ordering::SeqCst) {
        response.headers_mut().insert(ROSTER_RECONCILED_HEADER, HeaderValue::from_static("1"));
    }
    response
}

fn created_body(s: &TerminalSession, name: &str, cwd: &str) -> Value {
    let mut out = json!({ "id": s.id, "name": name, "cwd": cwd, "command": s.command, "createdAt": s.created_at });
    if let Some(topic) = &s.topic_id {
        out["topicId"] = topic.clone().into();
    }
    out["type"] = s.kind.clone().into();
    out["claudeSessionId"] = json!(s.claude_session_id.as_deref().filter(|c| !c.is_empty()));
    out
}

/// A resume id lands in an argv: only for claude types, only a uuid.
fn resume_id(raw: &Value, session_type: &str) -> Option<String> {
    if session_type != "claude-code" && session_type != "claude-code-team" {
        return None;
    }
    let id = raw.as_str().map(str::trim).filter(|s| !s.is_empty())?;
    let uuid = id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() });
    if !uuid {
        eprintln!("[Terminal] claudeSessionId ignored: not a uuid");
        return None;
    }
    Some(id.to_string())
}

async fn create(State(t): App, who: Who, headers: HeaderMap, bytes: Bytes) -> Response {
    let idempotency = headers.get("x-idempotency-key").and_then(|v| v.to_str().ok()).filter(|v| !v.is_empty()).map(str::to_string);
    if let Some(key) = &idempotency {
        let existing = lock(&t.idempotency).lookup(key, js::now_ms()).and_then(|id| t.session(&id));
        if let Some(s) = existing {
            return Reply::json(created_body(&s, &s.name, &s.cwd));
        }
    }
    let body = body_of(&bytes);
    let cwd_of = filled(&body["cwdOf"]);
    let requested = filled(&body["cwd"]);
    let mut supplied = requested.clone();
    if let (None, Some(key)) = (&requested, &cwd_of) {
        let key = key.clone();
        let env: topics_server_shared::api::Env = std::env::vars().collect();
        let found = t.ctx.db.read_blocking(move |c| {
            let archived = c
                .query_row(
                    "SELECT w.archived_checkout_ref FROM topics t JOIN worktrees w ON w.id = t.worktree_id WHERE t.session_key = ?",
                    [&key],
                    |r| r.get::<_, Option<String>>(0),
                )
                .optional()?
                .flatten()
                .is_some_and(|r| !r.is_empty());
            Ok((archived, agent_workspace::agent_workspace_for_session(c, &key, None, &env)))
        });
        match found {
            Ok((true, _)) => {
                return Reply::json_status(409, json!({ "error": "Reopen the chat to restore its worktree before opening a terminal.", "code": "archived_worktree_unavailable" }));
            }
            Ok((false, workspace)) => supplied = Some(workspace).filter(|w| !w.is_empty()),
            Err(error) => return Reply::error(500, &error.to_string()),
        }
    }
    // The folder of a terminal becomes a root of the file routes: a paired device
    // may only open one inside a known project (agents are exempt).
    let from_device = who.is_some_and(|Extension(c)| c.device.is_some());
    if let Some(cwd) = &supplied {
        if from_device && !agent_ok(&headers) && !is_client_project_path_accepted(cwd, &|p| t.neighbours.resolve_project_path(p), &host::home_text()) {
            return Reply::error(400, CLIENT_PROJECT_PATH_ERROR);
        }
    }
    let cwd = supplied.or_else(|| host::var("HOME")).unwrap_or_else(|| "/".into());
    let id = super::uuid();
    let name = filled(&body["name"]).unwrap_or_else(|| format!("Terminal {}", t.session_list().len() + 1));
    let command = filled(&body["command"]);
    let session_type = match body["type"].as_str() {
        Some(kind @ ("claude-code-team" | "claude-code" | "codex" | "opencode" | "kimi-code" | "muse")) => kind,
        _ => "shell",
    }
    .to_string();
    // `command` IS arbitrary execution and the server listens on the network.
    if command.is_some() && !agent_ok(&headers) {
        return unauthorized();
    }
    let failed = |message: String| Reply::error(502, &format!("Failed to create terminal: {message}"));
    if let Err(error) = t.ensure_bridge().await {
        return failed(error);
    }
    let request = SessionRequest {
        id: id.clone(),
        name: name.clone(),
        cwd: cwd.clone(),
        command,
        cols: side_of(&body["cols"]).unwrap_or(120).into(),
        rows: side_of(&body["rows"]).unwrap_or(30).into(),
        topic_id: filled(&body["topicId"]),
        claude_session_id: resume_id(&body["claudeSessionId"], &session_type),
        session_type,
        skip_permissions: body["skipPermissions"] != false,
        parent_session_key: None,
        name_source: "default".into(),
        launch: None,
    };
    // Its own task: a client that hangs up must not leave a PTY nobody listed.
    let task = {
        let t = t.clone();
        tokio::spawn(async move {
            let session = t.create_session(request).await?;
            if let Some(key) = &idempotency {
                lock(&t.idempotency).remember(key, &session.id, js::now_ms());
            }
            t.broadcast_roster();
            Ok::<_, String>(session)
        })
    };
    match task.await {
        Ok(Ok(session)) => Reply::json(created_body(&session, &name, &cwd)),
        Ok(Err(error)) => failed(error),
        Err(error) => failed(error.to_string()),
    }
}

async fn buffer(State(t): App, Path(id): Path<String>, headers: HeaderMap) -> Response {
    if !agent_ok(&headers) {
        return unauthorized();
    }
    let buffer = t.text_buffer(&id).await;
    Reply::json(json!({ "id": id, "buffer": buffer }))
}

async fn screen(State(t): App, Path(id): Path<String>, Query(query): Query<Vec<(String, String)>>, headers: HeaderMap) -> Response {
    if !agent_ok(&headers) {
        return unauthorized();
    }
    let full = query.iter().any(|(k, v)| k == "full" && v == "1");
    let screen = t.rendered(&id, !full).await;
    let text = screen_to_text(&screen);
    Reply::json(json!({
        "id": id, "lines": screen.lines, "text": text,
        "cursor": { "row": screen.cursor_row, "col": screen.cursor_col },
        "cols": screen.cols, "rows": screen.rows,
    }))
}

/// Raw input into the PTY: arbitrary execution, so the daemon token only.
async fn send(State(t): App, Path(id): Path<String>, headers: HeaderMap, bytes: Bytes) -> Response {
    if !agent_ok(&headers) {
        return unauthorized();
    }
    let Some(session) = t.session(&id) else { return not_found() };
    let body = body_of(&bytes);
    // `body.input || body.text || body.data`
    let truthy = |v: &Value| !matches!(v, Value::Null | Value::Bool(false)) && v != "" && v.as_f64() != Some(0.0);
    let input = ["input", "text", "data"].iter().map(|k| &body[*k]).find(|v| truthy(v)).and_then(Value::as_str);
    // Text only: an array of bytes would slip past the filter, ctrl+z included.
    let Some(input) = input else { return Reply::error(400, "No input provided") };
    let decision = resolve_terminal_send(Some(&session.kind), input);
    if decision.dropped {
        return Reply::json(json!({ "ok": false, "dropped": true, "sent": 0 }));
    }
    t.note_input(&id);
    if let Err(error) = t.send_to_bridge(json!({ "type": "write", "id": id, "data": decision.data })) {
        return Reply::error(500, &error);
    }
    if decision.enter == Some(true) {
        t.enter_later(id);
    }
    Reply::json(json!({ "ok": true, "sent": decision.sent, "pasted": decision.pasted }))
}

async fn resize(State(t): App, Path(id): Path<String>, bytes: Bytes) -> Response {
    if !t.exists(&id) {
        return not_found();
    }
    let body = body_of(&bytes);
    if let (Some(cols), Some(rows)) = (side_of(&body["cols"]), side_of(&body["rows"])) {
        {
            let mut inner = lock(&t.inner);
            if let Some(s) = inner.state.sessions.get_mut(&id) {
                s.cols = cols;
                s.rows = rows;
            }
            // Stamped before forwarding: the repaint it provokes is not work.
            inner.marks.note_resize(&id, js::now_ms());
        }
        if let Err(error) = t.send_to_bridge(json!({ "type": "resize", "id": id, "cols": cols, "rows": rows })) {
            return Reply::error(500, &error);
        }
    }
    Reply::json(json!({ "ok": true }))
}

async fn remove(State(t): App, Path(id): Path<String>) -> Response {
    // The fact before its consequences: a process that dies midway is finished at boot.
    let key = id.clone();
    let at = js::iso_time(js::now_ms());
    if let Err(error) = t.execute(
        "INSERT OR IGNORE INTO retirements (kind, ref_id, retired_at, reason) VALUES ('terminal', ?, ?, 'tab-close')",
        vec![Sql::Text(key), Sql::Text(at)],
    ) {
        eprintln!("[Terminal] retirement of {id} not recorded: {error}");
        return Reply::error(500, &error);
    }
    if !t.retire(&id, false, "terminal-delete") {
        return not_found();
    }
    Reply::json(json!({ "ok": true }))
}

async fn rename(State(t): App, Path(id): Path<String>, bytes: Bytes) -> Response {
    let body = body_of(&bytes);
    let Some(name) = body["name"].as_str() else { return Reply::error(400, "name (string) is required") };
    let collapsed = name.split(topics_server_agents_around::terminals::js::is_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    let name = String::from_utf16_lossy(&collapsed.encode_utf16().take(120).collect::<Vec<_>>());
    if name.is_empty() {
        return Reply::error(400, "name must not be empty");
    }
    let key = id.clone();
    let saved = t.ctx.db.read_blocking(move |c| c.query_row("SELECT id FROM terminal_sessions WHERE id = ?", [key], |_| Ok(())).optional()).ok().flatten();
    if !t.exists(&id) && saved.is_none() {
        return not_found();
    }
    if let Some(s) = lock(&t.inner).state.sessions.get_mut(&id) {
        s.name = name.clone();
        s.name_source = "user".into();
    }
    if let Err(error) = t.execute("UPDATE terminal_sessions SET name = ?, name_source = 'user' WHERE id = ?", vec![Sql::Text(name.clone()), Sql::Text(id.clone())]) {
        eprintln!("[Terminal] terminal_sessions: saving the new name of {id} failed: {error}");
    }
    t.broadcast_roster();
    Reply::json(json!({ "ok": true, "id": id, "name": name }))
}

/// A retired sub-agent is not a tab to reopen: it is left out.
async fn dormant(State(t): App, Query(query): Query<Vec<(String, String)>>) -> Response {
    let cwd = query.into_iter().find(|(k, _)| k == "cwd").map(|(_, v)| v);
    match t.ctx.db.read_blocking(move |c| Ok(crate::dormant::list(c, cwd.as_deref()))) {
        Ok(Some(reply)) => {
            let body: Value = serde_json::from_str(&reply.body).unwrap_or_else(|_| json!([]));
            Reply::json_status(reply.status, body)
        }
        _ => Reply::error(500, "the saved terminals cannot be read"),
    }
}

fn revived(s: &TerminalSession) -> Response {
    Reply::json(json!({
        "id": s.id, "name": s.name, "cwd": s.cwd, "command": s.command, "type": s.kind,
        "claudeSessionId": s.claude_session_id.as_deref().filter(|c| !c.is_empty()),
    }))
}

/// The saved row of a pane, and whether it is dormant.
async fn saved(t: &Terminals, id: &str) -> Option<(SessionRequest, bool)> {
    let key = id.to_string();
    let row = t.ctx.db.read(move |c| {
        c.query_row("SELECT * FROM terminal_sessions WHERE id = ?", [key], |r| {
            let text = |name: &str| r.get::<_, Option<String>>(name).ok().flatten().filter(|s| !s.is_empty());
            let side = |name: &str, default: u32| r.get::<_, Option<i64>>(name).ok().flatten().and_then(|n| u32::try_from(n).ok()).filter(|n| *n > 0).unwrap_or(default);
            let request = SessionRequest {
                id: r.get("id")?,
                name: text("name").unwrap_or_else(|| "Terminal".into()),
                cwd: text("cwd").unwrap_or_default(),
                command: None,
                cols: side("cols", 120),
                rows: side("rows", 30),
                topic_id: text("topic_id"),
                session_type: text("type").unwrap_or_else(|| "shell".into()),
                skip_permissions: r.get::<_, Option<i64>>("skip_permissions").ok().flatten() != Some(0),
                claude_session_id: text("claude_session_id"),
                parent_session_key: text("parent_session_key"),
                name_source: text("name_source").unwrap_or_else(|| "default".into()),
                launch: None,
            };
            Ok((request, text("status").as_deref() == Some("dormant")))
        })
        .optional()
    });
    row.await.ok().flatten()
}

impl Terminals {
    fn mark_active(&self, id: &str) {
        if let Err(error) = self.execute("UPDATE terminal_sessions SET status = 'active' WHERE id = ?", vec![Sql::Text(id.into())]) {
            eprintln!("[Terminal] terminal_sessions: marking {id} active failed: {error}");
        }
    }
}

async fn revive(State(t): App, Path(id): Path<String>) -> Response {
    // Already awake: the live session, never a second PTY over it.
    if let Some(s) = t.session(&id) {
        return revived(&s);
    }
    // One at a time per id: a double click must make one terminal.
    let turn = lock(&t.inner).state.reviving.entry(id.clone()).or_default().clone();
    let t2 = t.clone();
    let key = id.clone();
    let task = tokio::spawn(async move {
        let _turn = turn.lock().await;
        if let Some(s) = t2.session(&key) {
            return Ok(Some(s));
        }
        let Some((request, true)) = saved(&t2, &key).await else { return Ok(None) };
        t2.ensure_bridge().await?;
        let session = t2.create_session(request).await?;
        t2.mark_active(&key);
        t2.broadcast_roster();
        Ok::<_, String>(Some(session))
    });
    let answer = task.await;
    lock(&t.inner).state.reviving.shift_remove(&id);
    match answer {
        Ok(Ok(Some(s))) => revived(&s),
        Ok(Ok(None)) => Reply::error(404, "Dormant session not found"),
        Ok(Err(error)) => Reply::error(500, &format!("Failed to revive session: {error}")),
        Err(error) => Reply::error(500, &format!("Failed to revive session: {error}")),
    }
}

/// Restarts a live or dormant session in place, under its id.
async fn reload(State(t): App, Path(id): Path<String>) -> Response {
    if !lock(&t.inner).state.reloading.insert(id.clone()) {
        return Reply::error(409, "Reload already in progress for this session");
    }
    let (t2, key) = (t.clone(), id.clone());
    let task = tokio::spawn(async move {
        let response = reload_now(&t2, &key).await;
        lock(&t2.inner).state.reloading.remove(&key);
        response
    });
    task.await.unwrap_or_else(|error| {
        lock(&t.inner).state.reloading.remove(&id);
        Reply::error(500, &format!("Failed to reload session: {error}"))
    })
}

async fn reload_now(t: &Arc<Terminals>, id: &str) -> Response {
    // The snapshot is taken before the kill: the exit path may delete the row.
    let live = t.session(id);
    let request = match (&live, saved(t, id).await) {
        (Some(s), _) => request_of(s),
        (None, Some((request, _))) => request,
        (None, None) => return not_found(),
    };
    // Recreated only once the old PTY is gone: its `exit` is keyed by id alone.
    if t.exists(id) {
        t.kill(id, "reload", "POST /sessions/:id/reload");
        for _ in 0..24 {
            if !t.exists(id) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        }
        if t.exists(id) {
            return Reply::error(503, "Session did not stop in time. Please retry.");
        }
    }
    let failed = |error: String| Reply::error(500, &format!("Failed to reload session: {error}"));
    if let Err(error) = t.ensure_bridge().await {
        return failed(error);
    }
    // As Bun: no `nameSource`, so the recreated row says 'default' again.
    let request = SessionRequest { name_source: "default".into(), ..request };
    match t.create_session(request).await {
        Ok(session) => {
            t.mark_active(id);
            t.broadcast_roster();
            Reply::json(json!({ "id": session.id, "type": session.kind, "claudeSessionId": session.claude_session_id.filter(|c| !c.is_empty()) }))
        }
        Err(error) => failed(error),
    }
}

async fn environment(State(t): App, Path(id): Path<String>) -> Response {
    let root = std::fs::canonicalize(&t.root).unwrap_or_else(|_| t.root.clone());
    let cwd = std::env::current_dir().unwrap_or(root);
    let found = t.ctx.db.read(move |c| {
        let var = |name: &str| std::env::var(name).ok();
        Ok(crate::environment::of_topic(c, &crate::Host { cwd, var: &var }, &id))
    });
    match found.await {
        Ok(Some(reply)) => {
            let body: Value = serde_json::from_str(&reply.body).unwrap_or(Value::Null);
            Reply::json_status(reply.status, body)
        }
        // Kept as 501 on purpose: these inputs make Bun's answer depend on how
        // JavaScript treats them, and a different 200 would show a person the
        // wrong hooks or rules. They are: Windows (the paths are joined the Windows
        // way); a HOME that is not absolute; a settings file with a lone surrogate
        // or nested past serde's depth; `hooks` or `skillOverrides` that is an array
        // (or a string, for the second); a text cut at 200 units through a
        // surrogate pair; a file name that is not UTF-8; an MCP server or argument
        // of the wrong JSON type, where Bun throws or coerces it; a coordinator
        // table this schema cannot answer.
        Ok(None) => Reply::error(501, "not ported: this session's settings files cannot be read as Bun reads them"),
        Err(error) => Reply::error(500, &error.to_string()),
    }
}
