//! `native/server-worktrees` in the server without Bun: the routes of
//! `server/routes/worktrees.ts` that are not the two plain reads (`projects.rs`),
//! and the [`Manager`] every other area makes and removes worktrees with:
//! `app.services.find::<topics_server_worktrees::api::Manager>()`.
//!
//! THE CLEANUP TIMERS ARE NOT ARMED. A pass asked by hand runs, and keeps every
//! worktree, saying why: no dispatcher can tell which card has a turn in flight,
//! and no census says which outside session works in a folder.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::DefaultBodyLimit;
use axum::http::{header, HeaderMap, Method, Uri};
use axum::response::Response;
use axum::routing::{any, get, patch, post};
use axum::Router;
use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_core::{dirs, js, Ctx, Reply, Role};
use topics_server_system_around::security::small;
use topics_server_worktrees::api::{
    branch_inventory, check_relocation, forget_worktree, is_valid_worktree_name, placement_for, preview_plan, register_worktree, run_relocation,
    sweep_scratch, sweep_worktrees, CreateInput, DeleteOptions, LifecycleError, Manager, Worktree, SWEPT_KINDS,
};
use topics_server_worktrees::ports::LifecyclePorts;

use crate::App;

mod cleanup;
mod store;
#[cfg(test)]
mod tests;
mod ui_state;

use cleanup::Host;
use store::Store;

/// Bun's own limit on a request body.
const MAX_BODY: usize = 128 * 1024 * 1024;
const MODES: [&str; 3] = ["branch", "reuse", "detached"];
const BASE_REF_MAX: usize = 200;
const RELOCATE_ACTIONS: [&str; 5] = ["adopt", "move", "remove", "quarantine", "restore"];
const BAD_NAME: &str = "name must match /^[a-z][a-z0-9-]{0,63}$/";

pub fn install(app: &Arc<App>) {
    let events = app.ctx.events.clone();
    let store = Store {
        db: app.ctx.db.clone(),
        env: app.services.get::<topics_server_projects::Env>(),
        app: Arc::downgrade(app),
        runtime: tokio::runtime::Handle::current(),
        publish: Arc::new(move |frame| events.publish(frame)),
    };
    app.services.put(Arc::new(Manager::new(Box::new(store.clone()))));
    app.services.put(Arc::new(store));
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let manager = app.services.get::<Manager>();
    let store = app.services.get::<Store>();
    let token_file = dirs::topics_home().join("claude-hooks").join("hook-token");
    let legacy = [dirs::home().join(".claude/topics-app/hook-token"), dirs::home().join(".claude/topics-hook-token")];
    // Bun writes the token at boot: the hook scripts read it before their first call.
    let token: Option<Arc<str>> = hook_token(&token_file, &legacy).map(Arc::from);

    let handle = move |ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes| {
        let token = token.clone();
        let (manager, store) = (manager.clone(), store.clone());
        async move {
            let asked = Asked {
                method: &method,
                path: uri.path(),
                query: uri.query().unwrap_or(""),
                host: headers.get(header::HOST).and_then(|v| v.to_str().ok()).or_else(|| uri.authority().map(|a| a.as_str())),
                authorization: headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()),
                guest: ctx.caller.role == Some(Role::Guest),
                token: token.as_deref(),
                body: &body,
                manager,
                store,
            };
            let (response, frames) = answer(&asked).await;
            for frame in frames {
                ctx.events.publish(frame);
            }
            response
        }
    };
    Router::new()
        // GET of these two belongs to `projects.rs`.
        .route("/api/worktrees", post(handle.clone()))
        .route("/api/worktrees/{id}", patch(handle.clone()).delete(handle.clone()))
        .route("/api/worktrees/branches", any(handle.clone()))
        .route("/api/worktrees/gc", any(handle.clone()))
        .route("/api/worktrees/gc/plan", get(handle.clone()))
        .route("/api/worktrees/relocate", any(handle.clone()))
        .route("/api/worktrees/register", any(handle.clone()))
        .route("/api/worktrees/placement", any(handle.clone()))
        .route("/api/worktrees/unregister", any(handle))
        .layer(DefaultBodyLimit::max(MAX_BODY))
}

/// The throwaway checkouts a cut land left behind go now, before anything of this
/// process is in flight. Bun arms the collector here too: see the header.
pub fn start(app: &Arc<App>) {
    let manager = app.services.get::<Manager>();
    let spawned = std::thread::Builder::new().name("scratch-sweep".into()).spawn(move || match manager.host().root() {
        Ok(root) => {
            let gone = sweep_scratch(&root, &SWEPT_KINDS);
            if !gone.is_empty() {
                eprintln!("[scratch] {} throwaway checkouts of the process before, removed", gone.len());
            }
        }
        Err(why) => eprintln!("[scratch] boot sweep skipped: {why}"),
    });
    if let Err(error) = spawned {
        eprintln!("[scratch] boot sweep skipped: {error}");
    }
    eprintln!("[solo] worktree cleanup timers not armed: {}", cleanup::MISSING);
}

struct Asked<'a> {
    method: &'a Method,
    path: &'a str,
    query: &'a str,
    host: Option<&'a str>,
    authorization: Option<&'a str>,
    guest: bool,
    token: Option<&'a str>,
    body: &'a [u8],
    manager: Arc<Manager>,
    store: Arc<Store>,
}

type Answered = (Response, Vec<Value>);

fn plain(response: Response) -> Answered {
    (response, Vec::new())
}

fn refuse(status: u16, message: &str) -> Answered {
    plain(Reply::error(status, message))
}

fn refuse_with(status: u16, body: Value) -> Answered {
    // `errorResponse` with its extra fields: no `cache-control`.
    let mut response = Reply::json_status(status, body);
    response.headers_mut().remove(header::CACHE_CONTROL);
    plain(response)
}

fn failed(asked: &Asked<'_>, error: impl std::fmt::Display) -> Answered {
    eprintln!("[worktrees] {} {}: {error}", asked.method, asked.path);
    refuse(500, "Internal Server Error")
}

/// Git, the disk and the database block: off the async threads.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(work).await.map_err(|e| e.to_string())?
}

fn frame(kind: &str, worktree: Value) -> Value {
    json!({ "type": kind, "worktree": worktree, "payload_version": 1 })
}

async fn answer(asked: &Asked<'_>) -> Answered {
    match (asked.method.as_str(), asked.path) {
        ("GET", "/api/worktrees/branches") => inventory(asked).await,
        ("GET", "/api/worktrees/gc/plan") => plan(asked).await,
        ("POST", "/api/worktrees/relocate") => relocate(asked).await,
        (_, "/api/worktrees/register" | "/api/worktrees/placement" | "/api/worktrees/unregister") => registration(asked).await,
        ("POST", "/api/worktrees/gc") => collect(asked).await,
        ("POST", "/api/worktrees") => create(asked).await,
        (method, path) => {
            // Everything else under `/api/worktrees/` is Bun's `:id` route.
            let raw = path.strip_prefix("/api/worktrees/").unwrap_or("");
            let Some(id) = decode(raw).filter(|_| !raw.contains('/')) else { return refuse(500, "Internal Server Error") };
            match method {
                "PATCH" => rename(asked, id).await,
                "DELETE" => delete(asked, id).await,
                _ => refuse(404, "Not Found"),
            }
        }
    }
}

fn decode(segment: &str) -> Option<String> {
    let mut out = Vec::with_capacity(segment.len());
    let mut bytes = segment.bytes();
    while let Some(byte) = bytes.next() {
        if byte != b'%' {
            out.push(byte);
            continue;
        }
        let pair = [bytes.next()?, bytes.next()?];
        if !pair.iter().all(u8::is_ascii_hexdigit) {
            return None;
        }
        out.push(u8::from_str_radix(std::str::from_utf8(&pair).ok()?, 16).ok()?);
    }
    String::from_utf8(out).ok()
}

fn url_param(query: &str, name: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        (decode(&key.replace('+', " "))? == name).then(|| decode(&value.replace('+', " "))).flatten()
    })
}

/// `await req.json()` that answers `null`, then `if (!body)`.
fn read_body(body: &[u8]) -> Option<Value> {
    let value: Value = serde_json::from_slice(body).ok()?;
    let falsy = match &value {
        Value::Null | Value::Bool(false) => true,
        Value::String(s) => s.is_empty(),
        Value::Number(n) => n.as_f64() == Some(0.0),
        _ => false,
    };
    (!falsy).then_some(value)
}

fn text(body: &Value, key: &str) -> Option<String> {
    small::strip_ctrl(&body[key]).filter(|s| !s.is_empty())
}

/// `rowToWorktree`, same key order.
fn row_of(db: &Connection, id: &str) -> rusqlite::Result<Option<Value>> {
    db.query_row("SELECT * FROM worktrees WHERE id = ?", [id], |row| {
        let cell = |name: &str| -> rusqlite::Result<Value> {
            use rusqlite::types::ValueRef;
            Ok(match row.get_ref(name)? {
                ValueRef::Text(t) => Value::from(String::from_utf8_lossy(t).into_owned()),
                ValueRef::Integer(i) => Value::from(i),
                _ => Value::Null,
            })
        };
        // A column from before its migration reads as `null`.
        let optional = |name: &str| cell(name).unwrap_or(Value::Null);
        let mut out = Map::new();
        for (key, column) in [("id", "id"), ("projectId", "project_id"), ("name", "name")] {
            out.insert(key.into(), cell(column)?);
        }
        out.insert("branchName".into(), optional("branch_name"));
        out.insert("baseRef".into(), optional("base_ref"));
        out.insert("mode".into(), cell("mode")?);
        out.insert("absPath".into(), cell("abs_path")?);
        let archived = optional("archived_checkout_ref");
        if archived.as_str().is_some_and(|s| !s.is_empty()) {
            out.insert("archivedCheckoutRef".into(), archived);
        }
        out.insert("isPushed".into(), (cell("is_pushed")? == 1).into());
        out.insert("branchRenamed".into(), (cell("branch_renamed")? == 1).into());
        out.insert("status".into(), cell("status")?);
        out.insert("errorMessage".into(), optional("error_message"));
        out.insert("createdAt".into(), cell("created_at")?);
        out.insert("updatedAt".into(), cell("updated_at")?);
        let source = optional("source");
        out.insert("source".into(), if source.is_null() { "topics".into() } else { source });
        out.insert("sessionRef".into(), optional("session_ref"));
        Ok(Value::Object(out))
    })
    .optional()
}

async fn rename(asked: &Asked<'_>, id: String) -> Answered {
    let Some(body) = read_body(asked.body) else { return refuse(400, "body required") };
    let Some(wanted) = body.get("name") else {
        return refuse(400, "no mutable field provided (only `name` is editable in this phase)");
    };
    let Some(name) = small::strip_ctrl(wanted).filter(|n| is_valid_worktree_name(n)) else { return refuse(400, BAD_NAME) };
    let now = js::iso_time(js::now_ms());
    // A name already taken is a 500, as in Bun: its 409 looks for the index name,
    // which SQLite does not put in the message of a column index.
    let written = asked
        .store
        .db
        .write(move |c| {
            c.execute("UPDATE worktrees SET name = ?, updated_at = ? WHERE id = ?", [&name, &now, &id])?;
            row_of(c, &id)
        })
        .await;
    match written {
        Ok(Some(row)) => (Reply::json(&row), vec![frame("worktree:updated", row)]),
        Ok(None) => refuse(404, "Worktree not found"),
        Err(error) => failed(asked, error),
    }
}

async fn delete(asked: &Asked<'_>, id: String) -> Answered {
    let (manager, store) = (asked.manager.clone(), asked.store.clone());
    let done = blocking(move || {
        let Some(row) = store.worktree(&id)? else { return Ok(Ok(None)) };
        let removed = match manager.delete(&id, DeleteOptions { discard: true, ..DeleteOptions::default() }) {
            Ok(removed) => removed,
            Err(LifecycleError::Store(why)) => return Err(why),
            Err(refused) => return Ok(Err(refused)),
        };
        if !removed {
            return Ok(Ok(None));
        }
        store.unwatch(&row.abs_path);
        Ok(Ok(Some((id.clone(), store.purge_ui_state(&id)))))
    });
    match done.await {
        Ok(Ok(Some((id, Ok(mut frames))))) => {
            frames.push(frame("worktree:deleted", json!({ "id": id })));
            (Reply::json(json!({ "ok": true })), frames)
        }
        Ok(Ok(Some((_, Err(why))))) => refuse_with(500, json!({ "error": "Failed to purge ui_state references", "details": why })),
        Ok(Ok(None)) => refuse(404, "Worktree not found"),
        // The folder or its lock said no: the row is still there.
        Ok(Err(LifecycleError::Failed { message, stderr })) => refuse_with(409, json!({ "error": message, "details": first(&stderr, 1000) })),
        Ok(Err(other)) => refuse(409, &other.to_string()),
        Err(why) => failed(asked, why),
    }
}

/// `String.slice(0, max)`.
fn first(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

/// The row as the routes and the frames show it, the empty fields included.
fn shown(row: &Worktree) -> Value {
    let mut out = serde_json::to_value(row).unwrap_or(Value::Null);
    if let Some(fields) = out.as_object_mut() {
        fields.entry("source").or_insert_with(|| "topics".into());
        fields.entry("sessionRef").or_insert(Value::Null);
    }
    out
}

async fn create(asked: &Asked<'_>) -> Answered {
    let Some(body) = read_body(asked.body) else { return refuse(400, "body required") };
    let either = |snake: &str, camel: &str| {
        let key = if body.get(snake).is_some_and(|v| !v.is_null()) { snake } else { camel };
        text(&body, key)
    };
    let Some(project) = either("project_id", "projectId") else { return refuse(400, "project_id required") };
    if !text(&body, "mode").is_some_and(|m| MODES.contains(&m.as_str())) {
        return refuse(400, "mode must be one of: branch, reuse, detached");
    }
    let Some(base) = either("base_ref", "baseRef") else { return refuse(400, "base_ref required") };
    if base.len() > BASE_REF_MAX || !base.bytes().all(|b| b.is_ascii_alphanumeric() || b"_./-".contains(&b)) {
        return refuse(400, "base_ref contains invalid characters");
    }
    if body.get("name").is_some_and(|v| !v.is_null()) && !text(&body, "name").is_some_and(|n| is_valid_worktree_name(&n)) {
        return refuse(400, BAD_NAME);
    }
    let mode = text(&body, "mode").unwrap_or_default();
    let name = if body.get("name").is_some_and(|v| !v.is_null()) { text(&body, "name") } else { None };
    let input = CreateInput { project_id: project, name, mode, base_ref: base, resume_branch: None };
    let (manager, store) = (asked.manager.clone(), asked.store.clone());
    // `worktree:new` goes out before the `worktree:updated` of the finished checkout.
    let announce = move |row: &Worktree| (store.publish)(frame("worktree:new", shown(row)));
    match blocking(move || Ok(manager.create(input, announce))).await {
        Ok(Ok(row)) => plain(Reply::json_status(202, shown(&row))),
        Ok(Err(LifecycleError::Refused(why))) => refuse(400, &why),
        Ok(Err(taken @ LifecycleError::PathTaken(_))) => refuse(409, &taken.to_string()),
        Ok(Err(LifecycleError::Failed { message, stderr })) => {
            refuse_with(500, json!({ "error": format!("git failed: {message}"), "details": first(&stderr, 1000) }))
        }
        Ok(Err(LifecycleError::Store(why))) | Err(why) => failed(asked, why),
    }
}

async fn inventory(asked: &Asked<'_>) -> Answered {
    let Some(path) = url_param(asked.query, "project_path").filter(|p| !p.is_empty()) else { return refuse(400, "project_path richiesto") };
    let store = asked.store.clone();
    match blocking(move || branch_inventory(Path::new(&path), &store.cards_with_branches(&path)?)).await {
        Ok(body) => plain(Reply::json(body)),
        Err(why) => refuse(500, &why),
    }
}

fn host_of(asked: &Asked<'_>) -> Host {
    Host::new(&asked.store, &asked.manager)
}

async fn plan(asked: &Asked<'_>) -> Answered {
    let weigh = url_param(asked.query, "weigh").as_deref() == Some("1");
    let (manager, store, host) = (asked.manager.clone(), asked.store.clone(), host_of(asked));
    match blocking(move || preview_plan(&manager, &host, &host, store.max_per_project(), weigh, js::now_ms())).await {
        Ok(plan) => plain(Reply::json(json!({ "plan": plan }))),
        Err(why) => {
            eprintln!("[worktree-gc] preview: {why}");
            refuse(500, "the preview could not be built")
        }
    }
}

/// One pass by hand. What nobody can tell keeps the folder, and the summary says so.
async fn collect(asked: &Asked<'_>) -> Answered {
    let (store, host) = (asked.store.clone(), host_of(asked));
    let pass = move || {
        let rows: Vec<_> = store.worktrees()?.iter().filter_map(cleanup::collectable).collect();
        let summary = sweep_worktrees(&host, &rows, js::now_ms());
        let reasons: Map<String, Value> = summary.kept_reasons.iter().map(|(why, n)| (why.clone(), json!(n))).collect();
        let mut out = serde_json::to_value(&summary).map_err(|e| e.to_string())?;
        out["keptReasons"] = Value::Object(reasons);
        Ok(out)
    };
    match blocking(pass).await {
        Ok(summary) => plain(Reply::json(json!({ "ok": true, "summary": summary }))),
        Err(why) => failed(asked, why),
    }
}

async fn relocate(asked: &Asked<'_>) -> Answered {
    let body = read_body(asked.body).unwrap_or(Value::Null);
    let Some(path) = text(&body, "path").filter(|p| Path::new(p).is_absolute()) else { return refuse(400, "path must be an absolute path") };
    let Some(action) = text(&body, "action").filter(|a| RELOCATE_ACTIONS.contains(&a.as_str())) else {
        return refuse(400, &format!("action must be one of: {}", RELOCATE_ACTIONS.join(", ")));
    };
    let dry = body["dryRun"] == true;
    let (manager, store, host) = (asked.manager.clone(), asked.store.clone(), host_of(asked));
    let work = move || {
        let at = Path::new(&path);
        if dry {
            return Ok((json!({ "check": check_relocation(&manager, &host, &action, at)? }), Vec::new()));
        }
        let result = run_relocation(&manager, &host, &action, at)?;
        let mut frames = Vec::new();
        if result["ok"] == true {
            // The watchers are keyed by path: the old one would watch a folder that is gone.
            if action != "adopt" {
                store.unwatch(&path);
            }
            if let Some(id) = result["rowId"].as_str() {
                if action == "remove" {
                    frames.push(frame("worktree:deleted", json!({ "id": id })));
                } else if let Some(row) = store.worktree(id)? {
                    frames.push(frame(if action == "adopt" { "worktree:new" } else { "worktree:updated" }, shown(&row)));
                }
            }
        }
        Ok((result, frames))
    };
    match blocking(work).await {
        Ok((body, frames)) => (Reply::json(body), frames),
        Err(why) => failed(asked, why),
    }
}

async fn registration(asked: &Asked<'_>) -> Answered {
    // Who may use the door: a process of this machine holding the hook token.
    if asked.guest {
        return refuse(403, "not available to a guest");
    }
    if !small::is_loopback_host(asked.host) {
        return refuse(403, "worktree registration is localhost-only");
    }
    if !small::bearer_matches(asked.authorization, asked.token) {
        return refuse(401, "invalid hook token");
    }
    let method = asked.method.as_str();
    if method == "GET" && asked.path == "/api/worktrees/placement" {
        return placement(asked).await;
    }
    if method != "POST" {
        return refuse(405, "method not allowed");
    }
    let Some(body) = read_body(asked.body).filter(|b| b.is_object() || b.is_array()) else {
        return refuse(400, "body must be a JSON object");
    };
    let register = match asked.path {
        "/api/worktrees/unregister" => false,
        "/api/worktrees/register" => true,
        _ => return refuse(405, "method not allowed"),
    };
    let (manager, store) = (asked.manager.clone(), asked.store.clone());
    let work = move || {
        let (status, body) = if register {
            register_worktree(&manager, &|path| store.project_of(path), &host_name(), &body)?
        } else {
            forget_worktree(&manager, &body["path"])?
        };
        let mut frames = Vec::new();
        if status == 200 && body["removed"] == true {
            frames.push(frame("worktree:deleted", json!({ "id": body["id"] })));
        }
        if status == 200 && body["created"] == true {
            let row = body["id"].as_str().map(|id| store.worktree(id)).transpose()?.flatten();
            frames.extend(row.map(|row| frame("worktree:new", shown(&row))));
        }
        Ok((status, body, frames))
    };
    match blocking(work).await {
        Ok((status, body, frames)) => (Reply::json_status(status, body), frames),
        Err(why) => failed(asked, why),
    }
}

/// `hostname()`.
fn host_name() -> String {
    #[cfg(unix)]
    {
        let named = std::process::Command::new("hostname").output().ok().filter(|out| out.status.success());
        named.map(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned()).unwrap_or_default()
    }
    #[cfg(not(unix))]
    std::env::var("COMPUTERNAME").unwrap_or_default()
}

async fn placement(asked: &Asked<'_>) -> Answered {
    let refused = |status: u16, why: &str| plain(Reply::json_status(status, json!({ "error": why })));
    let Some(wanted) = url_param(asked.query, "project") else {
        let repo = url_param(asked.query, "repo");
        let (manager, store) = (asked.manager.clone(), asked.store.clone());
        return match blocking(move || placement_for(&manager, &|path| store.project_of(path), repo.as_deref())).await {
            Ok((status, body)) => plain(Reply::json_status(status, body)),
            Err(why) => failed(asked, why),
        };
    };
    let wanted = wanted.trim().to_owned();
    if wanted.is_empty() || wanted.encode_utf16().count() > 200 {
        return refused(400, "project must be a slug or an id");
    }
    let store = asked.store.clone();
    let found = blocking(move || {
        let project = store.projects()?.into_iter().find(|p| p.slug == wanted || p.id == wanted);
        project.map(|p| Ok(json!({ "root": store.root()?, "slug": p.slug, "projectId": p.id, "repo": p.path }))).transpose()
    });
    match found.await {
        Ok(Some(body)) => plain(Reply::json_status(200, body)),
        Ok(None) => refused(404, "no such project"),
        Err(why) => failed(asked, why),
    }
}

/// `resolveHookToken`: our file, else a legacy one adopted, else a new one. `None`
/// (every call refused) when no token can be made or kept.
fn hook_token(own: &Path, legacy: &[PathBuf]) -> Option<String> {
    let read = |path: &Path| {
        let token = std::fs::read_to_string(path).ok()?.trim().to_owned();
        ((32..=128).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_hexdigit())).then_some(token)
    };
    if let Some(token) = read(own) {
        return Some(token);
    }
    let token = legacy.iter().find_map(|p| read(p)).or_else(random_token)?;
    let write = || -> std::io::Result<()> {
        std::fs::create_dir_all(own.parent().unwrap_or(own))?;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(own)?;
        #[cfg(unix)]
        file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
        file.write_all(token.as_bytes())
    };
    match write() {
        Ok(()) => Some(token),
        Err(error) => {
            eprintln!("[claude-hooks] Failed to persist hook token: {error}");
            None
        }
    }
}

fn random_token() -> Option<String> {
    let mut bytes = [0u8; 32];
    std::io::Read::read_exact(&mut std::fs::File::open("/dev/urandom").ok()?, &mut bytes).ok()?;
    Some(bytes.iter().map(|b| format!("{b:02x}")).collect())
}
