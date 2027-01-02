//! `native/server-worktrees` in the server without Bun: the routes of
//! `server/routes/worktrees.ts` that are not the two plain reads (`projects.rs`).
//!
//! `install` puts `Arc<WorktreeManager>` and `Arc<GcRunner>` in the registry.
//! The crate's ports are in `worktrees/`.
//!
//! The cleanup timers are armed at `start` (`worktrees/timers.rs`). Who is inside
//! a folder and what is dirty are answered here; which card has a turn in flight
//! is asked to the dispatcher, and with no dispatcher every card is taken as
//! having one.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::DefaultBodyLimit;
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::Response;
use axum::routing::{any, get, patch, post};
use axum::Router;
use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_core::{dirs, js, Ctx, Db, Reply, Role};
use topics_server_dispatcher::engine::Handle;
use topics_server_files::watch::Watchers;
use topics_server_landing::history::carried::{commit_outside_main, OutsideMain};
use topics_server_landing::ports::Output;
use topics_server_shared::server::quiet_mode::quiet_skip;
use topics_server_system_around::security::small;
use topics_server_tasks::pure::board_base::project_id_for_path;
use topics_server_worktrees::api::{self as wt, is_valid_worktree_name, GcRunner, WorktreeError, WorktreeManager, WorktreeStore};

use crate::wire::capacity::peaks::app_data_dir;
use crate::App;

mod collector;
pub(super) mod gate;
pub(super) use gate::{cleanup_gate, trash_door};
pub(crate) mod host;
mod lifecycle;
mod register;
mod shallow;
mod timers;
#[cfg(test)]
mod tests;

/// Bun's own limit on a request body.
const MAX_BODY: usize = 128 * 1024 * 1024;
const MODES: [&str; 3] = ["branch", "reuse", "detached"];
const BASE_REF_MAX: usize = 200;
const RELOCATE_ACTIONS: [&str; 5] = ["adopt", "move", "remove", "quarantine", "restore"];
const BAD_NAME: &str = "name must match /^[a-z][a-z0-9-]{0,63}$/";
const NO_DISPATCHER: &str = "not wired: server-dispatcher::TaskDispatcher::is_in_flight";
/// The sweep's reason for a card with a turn in flight.
const IN_FLIGHT: &str = "turno in corso sul task";

pub fn install(app: &Arc<App>) {
    let neighbours = host::Neighbours::new(app);
    let store = WorktreeStore::new(app.ctx.db.clone(), tokio::runtime::Handle::current());
    app.services.put(WorktreeManager::new(store, Arc::new(lifecycle::Lifecycle(neighbours.clone()))));
    let collector = Arc::new(collector::Collector(neighbours.clone()));
    let checkouts = Arc::new(host::Checkouts(neighbours));
    let closer = wt::CardCloser::new(collector.clone(), checkouts.clone(), app.ctx.db.clone(), app_data_dir(app), wt::CloseWaits::default());
    // Where an earlier release told chats to write: those folders still have to leave.
    closer.also_clean(app.ctx.data_dir.clone());
    app.services.put(closer);
    app.services.put(Arc::new(GcRunner::new(collector, checkouts, app.ctx.db.clone())));
}

/// Is a delivery all on main: the delivered commit (a squash or a replay counts),
/// and with a branch its tips too (`commitOutsideMain`). `None`: git cannot tell. Blocks.
pub(crate) fn delivery_landed(app: &Arc<App>, repo: &Path, commit: &str, branch: Option<&str>) -> Option<bool> {
    let branches = host::Branches(host::Neighbours::new(app));
    let landed = match wt::commit_status_from_repo(&branches, repo, Some(commit), &topics_server_core::work_branch::of(repo)) {
        wt::CommitStatus::Merged => true,
        wt::CommitStatus::Unmerged | wt::CommitStatus::Reverted => false,
        wt::CommitStatus::Gone | wt::CommitStatus::Empty => return None,
    };
    let Some(branch) = branch.filter(|b| landed && !b.is_empty()) else { return Some(landed) };
    let call = |argv: &[&str], cwd: &str| {
        let run = topics_server_files::exec::Run { cwd: Some(cwd.into()), ..Default::default() };
        match topics_server_files::exec::run(argv, run, wt::LONG) {
            Ok(out) => Output { code: out.code.unwrap_or(124), stdout: out.stdout, stderr: out.stderr },
            Err(error) => Output { code: 127, stdout: String::new(), stderr: error.to_string() },
        }
    };
    match commit_outside_main(&call, &repo.to_string_lossy(), branch, Some(commit), &wt::published_main_ref(repo), None) {
        OutsideMain::Nothing => Some(true),
        OutsideMain::Commit(_) => Some(false),
        OutsideMain::Unknown => None,
    }
}

/// A card became done or was archived: its folders go, or the card says why not
/// (WORKTREE-22). Every road that closes a card calls this; with the same switch as
/// the timed cleanup, so a server that arms none removes nothing.
pub(crate) fn card_closed(app: &App, task_id: &str) {
    if app.services.find::<timers::Armed>().is_none() {
        return;
    }
    if let Some(closer) = app.services.find::<wt::CardCloser>() {
        closer.close(task_id);
    }
}

/// A chat was archived: its evidence folder goes (WORKTREE-23). Same switch as `card_closed`.
pub(crate) fn chat_archived(app: &App, topic_id: &str) {
    if app.services.find::<timers::Armed>().is_none() {
        return;
    }
    let closer = app.services.find::<wt::CardCloser>();
    #[cfg(test)]
    let closer = app.services.find::<CloserForTest>().map(|own| own.0.clone()).or(closer);
    if let Some(closer) = closer {
        closer.close_chat(topic_id);
    }
}

#[cfg(test)]
struct CloserForTest(Arc<wt::CardCloser>);

/// The cleanup armed with a closer of the test's own for chats: no timer runs.
#[cfg(test)]
pub(super) fn arm_closer_for_test(app: &App, closer: Arc<wt::CardCloser>) {
    app.services.put(Arc::new(CloserForTest(closer)));
    app.services.put(Arc::new(timers::Armed { _timers: Vec::new() }));
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let token_file = dirs::topics_home().join("claude-hooks").join("hook-token");
    let legacy = [dirs::home().join(".claude/topics-app/hook-token"), dirs::home().join(".claude/topics-hook-token")];
    // Bun writes the token at boot: the hook scripts read it before their first call.
    let token: Option<Arc<str>> = hook_token(&token_file, &legacy).map(Arc::from);

    let weak = Arc::downgrade(app);
    let handle = move |ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes| {
        let token = token.clone();
        let app = weak.upgrade();
        async move {
            let Some(app) = app else { return Reply::error(500, "Internal Server Error") };
            let asked = Asked {
                method: &method,
                path: uri.path(),
                query: uri.query().unwrap_or(""),
                host: headers.get(header::HOST).and_then(|v| v.to_str().ok()).or_else(|| uri.authority().map(|a| a.as_str())),
                authorization: headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()),
                // SECURITY: Bun also refuses a delegated node credential on the
                // registration door. `Caller` does not say whether there is one,
                // so only the Host check and the hook token stand against it.
                guest: ctx.caller.role == Some(Role::Guest),
                token: token.as_deref(),
                body: &body,
                app,
            };
            let (response, frames) = answer(&ctx.db, &asked).await;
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

/// The collector, the session reaper and the cap pass after a create, as Bun arms
/// them. A quiet copy arms none.
pub fn start(app: &Arc<App>) {
    let quiet = quiet_skip("worktree GC and session reaper", &topics_server_shared::api::process_env());
    timers::arm(app, quiet, &gate::report_dir());
    // Once per boot, off the boot's thread: git answers in its own time.
    let app = app.clone();
    std::thread::spawn(move || shallow::report(&app, &mut |line| eprintln!("{line}")));
}

/// `installWorktreeDeps` for a land, through the ports of the lifecycle. Blocks.
pub(super) fn install_deps(app: &Arc<App>, dir: &Path) -> wt::InstallResult {
    wt::install_worktree_deps(&lifecycle::Lifecycle(host::Neighbours::new(app)), dir, wt::INSTALL_TIMEOUT)
}

/// A kept reason that says a turn is running, when nobody can tell, says that.
fn honest(app: &App, reason: &str) -> String {
    if app.services.find::<Handle>().is_none() && reason == wt::normalize_keep_reason(IN_FLIGHT) {
        format!("turns in flight cannot be told ({NO_DISPATCHER})")
    } else {
        reason.to_owned()
    }
}

/// How long the first question waits for the whole preview before it answers
/// with what there is, and how long a follow-up waits.
const PREVIEW_WAIT: Duration = Duration::from_secs(6);
const FOLLOW_WAIT: Duration = Duration::from_secs(2);

/// The preview of a pass as `GET /api/worktrees/gc/plan` shows it; `None` when
/// it could not be built. One still working answers with `run`, to ask about it
/// again. Nothing is written. Blocks: on a blocking thread of the runtime.
pub(super) fn gc_plan(app: &App, weigh: bool, run: Option<u64>) -> Result<Option<Value>, String> {
    let runner = app.services.find::<GcRunner>().ok_or("not wired: server-worktrees::GcRunner")?;
    let wait = if run.is_some() { FOLLOW_WAIT } else { PREVIEW_WAIT };
    let answer = runner.plan_within(weigh, run, wait, |work| {
        tokio::task::spawn_blocking(work);
    });
    let Some(wt::PreviewAnswer { mut plan, run }) = answer else { return Ok(None) };
    for planned in plan.entries.iter_mut().filter_map(|e| e.planned.as_mut()) {
        planned.reason = honest(app, &planned.reason);
    }
    let names: std::collections::HashMap<String, String> = app
        .ctx
        .db
        .read_blocking(|c| c.prepare("SELECT id, name FROM projects WHERE name IS NOT NULL")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect())
        .unwrap_or_default();
    let mut payload = wt::to_plan_payload(&plan, |id| names.get(id).cloned());
    payload.run = run;
    serde_json::to_value(payload).map(Some).map_err(|e| e.to_string())
}

/// One pass now; `null` when it failed, as in Bun. Blocks: call it on a
/// blocking thread of the runtime.
pub(super) fn gc_run(app: &App) -> Result<Value, String> {
    let runner = app.services.find::<GcRunner>().ok_or("not wired: server-worktrees::GcRunner")?;
    let Some(summary) = runner.run_worktree_gc() else { return Ok(Value::Null) };
    let mut out = serde_json::to_value(&summary).map_err(|e| e.to_string())?;
    // Bun's `keptReasons` is an object.
    out["keptReasons"] = Value::Object(summary.sweep.kept_reasons.iter().map(|(reason, n)| (honest(app, reason), json!(n))).collect());
    Ok(out)
}

/// A collector call of a route: off the async threads.
async fn collected<T: Send + 'static>(asked: &Asked<'_>, work: impl FnOnce(&App) -> Result<T, String> + Send + 'static) -> Result<T, Answered> {
    let app = asked.app.clone();
    match tokio::task::spawn_blocking(move || work(&app)).await {
        Ok(Ok(done)) => Ok(done),
        Ok(Err(why)) => Err(not_wired(asked, &why)),
        Err(error) => Err(failed(asked, error)),
    }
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
    app: Arc<App>,
}

type Answered = (Response, Vec<Value>);

fn plain(response: Response) -> Answered {
    (response, Vec::new())
}

fn refuse(status: u16, message: &str) -> Answered {
    plain(Reply::error(status, message))
}

/// `errorResponse` with `details`: no `Cache-Control`, unlike `Reply::json_status`.
fn refuse_detailed(status: u16, message: &str, details: &str) -> Answered {
    let details: String = details.chars().take(1000).collect();
    let mut response = Response::new(Body::from(js::stringify(&json!({ "error": message, "details": details }))));
    *response.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    plain(response)
}

fn not_wired(asked: &Asked<'_>, what: &str) -> Answered {
    eprintln!("[solo] {} {}: {what}", asked.method, asked.path);
    refuse(501, what)
}

fn failed(asked: &Asked<'_>, error: impl std::fmt::Display) -> Answered {
    eprintln!("[worktrees] {} {}: {error}", asked.method, asked.path);
    refuse(500, "Internal Server Error")
}

fn frame(kind: &str, worktree: Value) -> Value {
    json!({ "type": kind, "worktree": worktree, "payload_version": 1 })
}

/// The manager's work, off the async threads.
async fn managed<T: Send + 'static>(
    asked: &Asked<'_>,
    work: impl FnOnce(Arc<WorktreeManager>) -> T + Send + 'static,
) -> Result<T, Answered> {
    let Some(manager) = asked.app.services.find::<WorktreeManager>() else {
        return Err(not_wired(asked, "not wired: server-worktrees::WorktreeManager"));
    };
    tokio::task::spawn_blocking(move || work(manager)).await.map_err(|error| failed(asked, error))
}

async fn answer(db: &Db, asked: &Asked<'_>) -> Answered {
    match (asked.method.as_str(), asked.path) {
        ("GET", "/api/worktrees/branches") => branches(db, asked).await,
        ("GET", "/api/worktrees/gc/plan") => {
            let weigh = url_param(asked.query, "weigh").as_deref() == Some("1");
            let run = url_param(asked.query, "run").and_then(|run| run.parse().ok());
            match collected(asked, move |app| gc_plan(app, weigh, run)).await {
                Ok(Some(plan)) => plain(Reply::json(json!({ "plan": plan }))),
                Ok(None) => refuse(500, "the preview could not be built"),
                Err(answered) => answered,
            }
        }
        ("POST", "/api/worktrees/relocate") => relocate(db, asked).await,
        (_, "/api/worktrees/register" | "/api/worktrees/placement" | "/api/worktrees/unregister") => registration(db, asked).await,
        ("POST", "/api/worktrees/gc") => match collected(asked, gc_run).await {
            Ok(summary) => plain(Reply::json(json!({ "ok": true, "summary": summary }))),
            Err(answered) => answered,
        },
        ("POST", "/api/worktrees") => create(asked).await,
        (method, path) => {
            // Everything else under `/api/worktrees/` is Bun's `:id` route.
            let raw = path.strip_prefix("/api/worktrees/").unwrap_or("");
            let Some(id) = decode(raw).filter(|_| !raw.contains('/')) else { return refuse(500, "Internal Server Error") };
            match method {
                "PATCH" => rename(db, asked, id).await,
                "DELETE" => delete(db, asked, id).await,
                "GET" | "HEAD" => one(db, asked, id).await,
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

async fn rename(db: &Db, asked: &Asked<'_>, id: String) -> Answered {
    let Some(body) = read_body(asked.body) else { return refuse(400, "body required") };
    let Some(wanted) = body.get("name") else {
        return refuse(400, "no mutable field provided (only `name` is editable in this phase)");
    };
    let Some(name) = small::strip_ctrl(wanted).filter(|n| is_valid_worktree_name(n)) else { return refuse(400, BAD_NAME) };
    let now = js::iso_time(js::now_ms());
    // A name already taken is a 500, as in Bun: its 409 looks for the index name,
    // which SQLite does not put in the message of a column index.
    let written = db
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

async fn one(db: &Db, asked: &Asked<'_>, id: String) -> Answered {
    let row = match db.read(move |c| row_of(c, &id)).await {
        Ok(Some(row)) => row,
        Ok(None) => return refuse(404, "Worktree not found"),
        Err(error) => return failed(asked, error),
    };
    let path = row["absPath"].as_str().unwrap_or_default().to_owned();
    match managed(asked, move |m| m.port_for_path(&path)).await {
        Ok(Ok(port)) => {
            let mut row = row;
            row["port"] = port.into();
            plain(Reply::json(row))
        }
        Ok(Err(error)) => failed(asked, error),
        Err(answered) => answered,
    }
}

async fn delete(db: &Db, asked: &Asked<'_>, id: String) -> Answered {
    let wanted = id.clone();
    let path = match db.read(move |c| row_of(c, &wanted)).await {
        Ok(Some(row)) => row["absPath"].as_str().unwrap_or_default().to_owned(),
        Ok(None) => return refuse(404, "Worktree not found"),
        Err(error) => return failed(asked, error),
    };
    let wanted = id.clone();
    // A person asked: no guard over uncommitted work.
    let options = wt::DeleteWorktree { discard: true, ..Default::default() };
    match managed(asked, move |m| m.delete(&wanted, options)).await {
        Ok(Ok(true)) => {}
        Ok(Ok(false)) => return refuse(404, "Worktree not found"),
        // The folder survived: the row stays so the cleanup retries.
        Ok(Err(error @ WorktreeError::Operation { .. })) => return refuse_detailed(409, &error.to_string(), stderr_of(&error)),
        Ok(Err(error)) => return failed(asked, error),
        Err(answered) => return answered,
    }
    // Paths are reused: a watcher left on this one would keep a same-name worktree silent.
    if let Some(watchers) = asked.app.services.find::<Watchers>() {
        // Closing a watcher waits for macOS to let it go.
        topics_server_core::off_the_loop(|| watchers.unwatch(Path::new(&path)));
    }
    let wanted = id.clone();
    let mut frames = match db.write(move |c| purge_ui_state(c, &wanted)).await {
        Ok(frames) => frames,
        Err(error) => return refuse_detailed(500, "Failed to purge ui_state references", &error.to_string()),
    };
    frames.push(frame("worktree:deleted", json!({ "id": id })));
    (Reply::json(json!({ "ok": true })), frames)
}

fn stderr_of(error: &WorktreeError) -> &str {
    match error {
        WorktreeError::Operation { stderr, .. } => stderr,
        _ => "",
    }
}

/// `purgeWorktreeFromUiState`: no snapshot brings the deleted id back. Answers
/// the frames of the rows it rewrote.
fn purge_ui_state(db: &Connection, worktree: &str) -> rusqlite::Result<Vec<Value>> {
    let tx = db.unchecked_transaction()?;
    let rows = tx
        .prepare("SELECT key, value FROM ui_state")?
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut seq: i64 = tx.query_row("SELECT COALESCE(MAX(server_seq), 0) FROM ui_state", [], |r| r.get(0))?;
    let mut frames = Vec::new();
    for (key, raw) in rows {
        let Some(mut value) = raw.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()) else { continue };
        let Some(object) = value.as_object_mut() else { continue };
        let mut mutated = false;
        if let Some(open) = object.get_mut("openWorktreeIds").and_then(Value::as_array_mut) {
            let before = open.len();
            open.retain(|id| id != worktree);
            mutated |= open.len() != before;
        }
        if object.get("activeWorktreeId").is_some_and(|id| id == worktree) {
            object.shift_remove("activeWorktreeId");
            mutated = true;
        }
        if let Some(panes) = object.get_mut("worktreeIdsByPane").and_then(Value::as_object_mut) {
            let before = panes.len();
            panes.retain(|_, id| id != worktree);
            mutated |= panes.len() != before;
        }
        if !mutated {
            continue;
        }
        seq += 1;
        tx.execute(
            "UPDATE ui_state SET value = ?, payload_version = 2, server_seq = ?, updated_at = datetime('now') WHERE key = ?",
            rusqlite::params![js::stringify(&value), seq, key],
        )?;
        frames.push(json!({ "type": "ui-state:updated", "key": key, "value": value, "payload_version": 2, "server_seq": seq }));
    }
    tx.commit()?;
    Ok(frames)
}

async fn create(asked: &Asked<'_>) -> Answered {
    let Some(body) = read_body(asked.body) else { return refuse(400, "body required") };
    let either = |snake: &str, camel: &str| {
        let key = if body.get(snake).is_some_and(|v| !v.is_null()) { snake } else { camel };
        text(&body, key)
    };
    let Some(project_id) = either("project_id", "projectId") else { return refuse(400, "project_id required") };
    let mode = match text(&body, "mode").filter(|m| MODES.contains(&m.as_str())).as_deref() {
        Some("branch") => wt::Mode::Branch,
        Some("reuse") => wt::Mode::Reuse,
        Some(_) => wt::Mode::Detached,
        None => return refuse(400, "mode must be one of: branch, reuse, detached"),
    };
    let Some(base_ref) = either("base_ref", "baseRef") else { return refuse(400, "base_ref required") };
    if base_ref.len() > BASE_REF_MAX || !base_ref.bytes().all(|b| b.is_ascii_alphanumeric() || b"_./-".contains(&b)) {
        return refuse(400, "base_ref contains invalid characters");
    }
    let mut name = None;
    if body.get("name").is_some_and(|v| !v.is_null()) {
        name = text(&body, "name").filter(|n| is_valid_worktree_name(n));
        if name.is_none() {
            return refuse(400, BAD_NAME);
        }
    }
    let input = wt::CreateWorktree { project_id, name, mode, base_ref, resume_branch: None };
    match managed(asked, move |m| m.create(input)).await {
        Ok(Ok(row)) => {
            let row = json!(row);
            (Reply::json_status(202, &row), vec![frame("worktree:new", row)])
        }
        Ok(Err(error @ WorktreeError::Refused(_))) => refuse(400, &error.to_string()),
        Ok(Err(error @ WorktreeError::PathConflict(_))) => refuse(409, &error.to_string()),
        Ok(Err(error @ WorktreeError::Operation { .. })) => refuse_detailed(500, &format!("git failed: {error}"), stderr_of(&error)),
        Ok(Err(error)) => failed(asked, error),
        Err(answered) => answered,
    }
}

/// A refusal of the action is a 200 with the reasons, not an error.
async fn relocate(db: &Db, asked: &Asked<'_>) -> Answered {
    let body = read_body(asked.body).unwrap_or(Value::Null);
    let Some(path) = text(&body, "path").filter(|p| Path::new(p).is_absolute()) else { return refuse(400, "path must be an absolute path") };
    let action = text(&body, "action").and_then(|a| serde_json::from_value::<wt::RelocateAction>(Value::String(a)).ok());
    let Some(action) = action else { return refuse(400, &format!("action must be one of: {}", RELOCATE_ACTIONS.join(", "))) };
    let at = path.clone();
    if body["dryRun"] == true {
        return match managed(asked, move |m| wt::check_relocation(&m, action, &at)).await {
            Ok(Ok(check)) => plain(Reply::json(json!({ "check": check }))),
            Ok(Err(error)) => failed(asked, error),
            Err(answered) => answered,
        };
    }
    let result = match managed(asked, move |m| wt::run_relocation(&m, action, &at)).await {
        Ok(Ok(result)) => result,
        Ok(Err(error)) => return failed(asked, error),
        Err(answered) => return answered,
    };
    let mut frames = Vec::new();
    if result.ok {
        if let Some(runner) = asked.app.services.find::<GcRunner>() {
            runner.forget_previews();
        }
        // The watchers are keyed by path: the old one would watch a folder that is gone.
        if action != wt::RelocateAction::Adopt {
            if let Some(watchers) = asked.app.services.find::<Watchers>() {
                topics_server_core::off_the_loop(|| watchers.unwatch(Path::new(&path)));
            }
        }
        if let Some(id) = result.row_id.clone() {
            if action == wt::RelocateAction::Remove {
                frames.push(frame("worktree:deleted", json!({ "id": id })));
            } else {
                match db.read(move |c| row_of(c, &id)).await {
                    Ok(Some(row)) => {
                        let kind = if action == wt::RelocateAction::Adopt { "worktree:new" } else { "worktree:updated" };
                        frames.push(frame(kind, row));
                    }
                    Ok(None) => {}
                    Err(error) => return failed(asked, error),
                }
            }
        }
    }
    (Reply::json(&result), frames)
}

/// The local branches not on the base one, with the card each belongs to.
async fn branches(db: &Db, asked: &Asked<'_>) -> Answered {
    let Some(project) = url_param(asked.query, "project_path").filter(|p| !p.is_empty()) else { return refuse(400, "project_path richiesto") };
    let path = project.clone();
    let scan = match tokio::task::spawn_blocking(move || wt::scan_branches_outside_base(Path::new(&path))).await {
        Ok(scan) => scan,
        Err(error) => return failed(asked, error),
    };
    let empty = |reason: &str| {
        let entries = wt::build_branch_inventory(&[], &[]);
        let summary = wt::summarize_inventory(&entries);
        plain(Reply::json(json!({ "entries": entries, "summary": summary, "base": null, "reason": reason })))
    };
    let branches = match scan {
        wt::BranchScan::Ok { branches, .. } => branches,
        wt::BranchScan::NoBase => return empty("no-base"),
        wt::BranchScan::NotARepo => return empty("not-a-repo"),
        // A project pointing at a vanished folder hides branches: "none" would be a lie.
        wt::BranchScan::NoPath => return refuse(500, &format!("git: {project} non esiste")),
    };
    let board = project_id_for_path(&project);
    let tasks = db
        .read(move |c| {
            c.prepare(
                "SELECT t.id, t.text, t.status, t.delivery_branch, w.branch_name FROM tasks t \
                 LEFT JOIN topics tp ON tp.id = t.assigned_topic_id LEFT JOIN worktrees w ON w.id = tp.worktree_id \
                 WHERE t.project_id = ? AND t.archived = 0",
            )?
            .query_map([board], |r| {
                Ok(wt::TaskBranchRef {
                    task_id: r.get(0)?,
                    task_text: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    task_status: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                    delivery_branch: r.get(3)?,
                    worktree_branch: r.get(4)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()
        })
        .await;
    match tasks {
        Ok(tasks) => {
            let entries = wt::build_branch_inventory(&branches, &tasks);
            let summary = wt::summarize_inventory(&entries);
            plain(Reply::json(json!({ "entries": entries, "summary": summary })))
        }
        Err(error) => failed(asked, error),
    }
}

async fn registration(db: &Db, asked: &Asked<'_>) -> Answered {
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
    match asked.path {
        "/api/worktrees/unregister" => unregister(db, asked, &body["path"]).await,
        "/api/worktrees/register" => {
            if let Some(why) = register::shape_refusal(&body) {
                return plain(Reply::json_status(400, json!({ "error": why })));
            }
            let machine = super::review::hostname().unwrap_or_default();
            match managed(asked, move |m| register::register(&m, &body, &machine)).await {
                Ok(Ok(done)) => {
                    let frames = done.created.map(|row| frame("worktree:new", row)).into_iter().collect();
                    (Reply::json_status(done.status, done.body), frames)
                }
                Ok(Err(error)) => failed(asked, error),
                Err(answered) => answered,
            }
        }
        _ => refuse(405, "method not allowed"),
    }
}

async fn placement(asked: &Asked<'_>) -> Answered {
    let refused = |status: u16, why: &str| plain(Reply::json_status(status, json!({ "error": why })));
    let Some(wanted) = url_param(asked.query, "project") else {
        let Some(repo) = url_param(asked.query, "repo").filter(|r| Path::new(r).is_absolute()) else {
            return refused(400, "repo must be an absolute path");
        };
        return match managed(asked, move |m| register::placement_for(&m, &repo)).await {
            Ok(body) => plain(Reply::json_status(200, body)),
            Err(answered) => answered,
        };
    };
    let wanted = wanted.trim().to_owned();
    if wanted.is_empty() || wanted.encode_utf16().count() > 200 {
        return refused(400, "project must be a slug or an id");
    }
    match managed(asked, move |m| register::placement_of_project(&m, &wanted)).await {
        Ok(Some(body)) => plain(Reply::json_status(200, body)),
        Ok(None) => refused(404, "no such project"),
        Err(answered) => answered,
    }
}

/// Drops the root ledger's entry of `{root}/{slug}/{name}` (`forgetFolderOwned`),
/// where `{root}` proves with its sentinel that Topics uses it.
fn forget_owned(path: &Path) {
    let (Some(name), Some(slug_dir)) = (path.file_name(), path.parent()) else { return };
    let (Some(slug), Some(root)) = (slug_dir.file_name(), slug_dir.parent()) else { return };
    if root.join(".topics-worktree-root").is_file() {
        // Nothing to forget is the common case.
        let _ = std::fs::remove_file(root.join(".topics-owned").join(slug).join(name));
    }
}

/// `forgetWorktree`: only the row of another tool's checkout whose folder is gone.
async fn unregister(db: &Db, asked: &Asked<'_>, path: &Value) -> Answered {
    let Some(path) = register::absolute(path) else {
        return plain(Reply::json_status(400, json!({ "error": "path must be an absolute path" })));
    };
    let path = wt::canonical_path(path);
    let done = db
        .write(move |c| {
            let wanted = path.to_string_lossy().into_owned();
            let id: Option<String> = c.query_row("SELECT id FROM worktrees WHERE abs_path = ?", [wanted], |r| r.get(0)).optional()?;
            let Some(id) = id else { return Ok((200, json!({ "removed": false, "id": null }))) };
            let row = row_of(c, &id)?.unwrap_or_default();
            if row["source"] == "topics" {
                return Ok((409, json!({ "error": "a worktree Topics made is removed by Topics, not unregistered" })));
            }
            if path.exists() {
                return Ok((409, json!({ "error": "the folder is still there: remove it first, or let the GC judge it" })));
            }
            forget_owned(&path);
            let removed = c.execute("DELETE FROM worktrees WHERE id = ?", [&id])? > 0;
            Ok((200, json!({ "removed": removed, "id": id })))
        })
        .await;
    match done {
        Ok((status, body)) => {
            let frames = if body["removed"] == true { vec![frame("worktree:deleted", json!({ "id": body["id"] }))] } else { Vec::new() };
            (Reply::json_status(status, body), frames)
        }
        Err(error) => failed(asked, error),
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
    getrandom::fill(&mut bytes).ok()?;
    Some(bytes.iter().map(|b| format!("{b:02x}")).collect())
}
