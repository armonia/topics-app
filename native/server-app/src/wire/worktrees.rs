//! `native/server-worktrees` in the server without Bun: the routes of
//! `server/routes/worktrees.ts` that are not the two plain reads (`projects.rs`).
//!
//! Served for real: the rename, the refusals of every route, the token door and
//! `unregister`. What needs the lifecycle, branch or collector code that
//! `server-worktrees` does not have yet answers 501 with the missing function.
//!
//! THE CLEANUP TIMERS ARE NOT ARMED, and `POST /api/worktrees/gc` is 501: who is
//! inside a folder (terminals, sub-agents, chats, scripts, outside sessions) and
//! which card has a turn in flight cannot be asked of anybody yet, and neither
//! can the acts (delete, free, archive, slim, park).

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
use topics_server_core::{dirs, js, Ctx, Db, DbError, Reply, Role};
use topics_server_system_around::security::small;
use topics_server_worktrees::api::is_valid_worktree_name;

use crate::App;

/// Bun's own limit on a request body.
const MAX_BODY: usize = 128 * 1024 * 1024;
const MODES: [&str; 3] = ["branch", "reuse", "detached"];
const BASE_REF_MAX: usize = 200;
const RELOCATE_ACTIONS: [&str; 5] = ["adopt", "move", "remove", "quarantine", "restore"];
/// `WORKTREE_CREATORS` without `topics`, which may not register itself.
const OTHER_CREATORS: [&str; 7] = ["claude-code", "claude-desktop", "codex", "jcode", "muse", "workflow", "adopted"];
const BAD_NAME: &str = "name must match /^[a-z][a-z0-9-]{0,63}$/";

pub fn install(_app: &Arc<App>) {}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let projects = app.services.get::<topics_server_projects::Env>();
    let token_file = dirs::topics_home().join("claude-hooks").join("hook-token");
    let legacy = [dirs::home().join(".claude/topics-app/hook-token"), dirs::home().join(".claude/topics-hook-token")];
    // Bun writes the token at boot: the hook scripts read it before their first call.
    let token: Option<Arc<str>> = hook_token(&token_file, &legacy).map(Arc::from);

    let handle = move |ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes| {
        let token = token.clone();
        let projects = projects.clone();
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
                projects,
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

/// Bun arms the collector here. It stays off: see the header.
pub fn start(_app: &Arc<App>) {
    eprintln!("[solo] worktree cleanup not armed: its protections are not wired (who is inside a folder, turns in flight)");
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
    projects: Arc<topics_server_projects::Env>,
}

type Answered = (Response, Vec<Value>);

fn plain(response: Response) -> Answered {
    (response, Vec::new())
}

fn refuse(status: u16, message: &str) -> Answered {
    plain(Reply::error(status, message))
}

fn not_wired(asked: &Asked<'_>, function: &str) -> Answered {
    eprintln!("[solo] not ported: {} {}", asked.method, asked.path);
    refuse(501, &format!("not wired: {function}"))
}

fn failed(asked: &Asked<'_>, error: DbError) -> Answered {
    eprintln!("[worktrees] {} {}: {error}", asked.method, asked.path);
    refuse(500, "Internal Server Error")
}

fn frame(kind: &str, worktree: Value) -> Value {
    json!({ "type": kind, "worktree": worktree, "payload_version": 1 })
}

async fn answer(db: &Db, asked: &Asked<'_>) -> Answered {
    match (asked.method.as_str(), asked.path) {
        ("GET", "/api/worktrees/branches") => {
            if url_param(asked.query, "project_path").filter(|p| !p.is_empty()).is_none() {
                return refuse(400, "project_path richiesto");
            }
            not_wired(asked, "server-worktrees::scan_branches_outside_base")
        }
        ("GET", "/api/worktrees/gc/plan") => not_wired(asked, "server-worktrees::preview_pass"),
        ("POST", "/api/worktrees/relocate") => relocate(asked),
        (_, "/api/worktrees/register" | "/api/worktrees/placement" | "/api/worktrees/unregister") => registration(db, asked).await,
        ("POST", "/api/worktrees/gc") => not_wired(asked, "server-worktrees::run_worktree_gc"),
        ("POST", "/api/worktrees") => create(db, asked).await,
        (method, path) => {
            // Everything else under `/api/worktrees/` is Bun's `:id` route.
            let raw = path.strip_prefix("/api/worktrees/").unwrap_or("");
            let Some(id) = decode(raw).filter(|_| !raw.contains('/')) else { return refuse(500, "Internal Server Error") };
            match method {
                "PATCH" => rename(db, asked, id).await,
                "DELETE" => delete(db, asked, id).await,
                "GET" | "HEAD" => missing_or(db, asked, id, "server-worktrees::port_for_path").await,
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

/// 404 for a row that is not there, else the function that would act on it.
async fn missing_or(db: &Db, asked: &Asked<'_>, id: String, function: &str) -> Answered {
    match db.read(move |c| row_of(c, &id)).await {
        Ok(Some(_)) => not_wired(asked, function),
        Ok(None) => refuse(404, "Worktree not found"),
        Err(error) => failed(asked, error),
    }
}

async fn delete(db: &Db, asked: &Asked<'_>, id: String) -> Answered {
    missing_or(db, asked, id, "server-worktrees::delete").await
}

async fn create(db: &Db, asked: &Asked<'_>) -> Answered {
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
    let wanted = project.clone();
    let path = db.read(move |c| c.query_row("SELECT path FROM projects WHERE id = ?", [wanted], |r| r.get::<_, String>(0)).optional()).await;
    let path = match path {
        Ok(Some(path)) => path,
        Ok(None) => return refuse(400, &format!("Project not found: {project}")),
        Err(error) => return failed(asked, error),
    };
    let dot_git = Path::new(&path).join(".git");
    if !dot_git.exists() {
        return refuse(400, &format!("Project path is not a git repository: {path}"));
    }
    if dot_git.is_file() {
        return refuse(400, &format!("Cannot create worktrees from inside an existing worktree ({path}). Pick the original repository instead."));
    }
    not_wired(asked, "server-worktrees::create")
}

fn relocate(asked: &Asked<'_>) -> Answered {
    let body = read_body(asked.body).unwrap_or(Value::Null);
    if !text(&body, "path").is_some_and(|p| Path::new(&p).is_absolute()) {
        return refuse(400, "path must be an absolute path");
    }
    if !text(&body, "action").is_some_and(|a| RELOCATE_ACTIONS.contains(&a.as_str())) {
        return refuse(400, &format!("action must be one of: {}", RELOCATE_ACTIONS.join(", ")));
    }
    let dry = body["dryRun"] == true;
    not_wired(asked, if dry { "server-worktrees::check_relocation" } else { "server-worktrees::run_relocation" })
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
        return placement(db, asked).await;
    }
    if method != "POST" {
        return refuse(405, "method not allowed");
    }
    let Some(body) = read_body(asked.body).filter(|b| b.is_object() || b.is_array()) else {
        return refuse(400, "body must be a JSON object");
    };
    match asked.path {
        "/api/worktrees/unregister" => unregister(db, asked, &body["path"]).await,
        "/api/worktrees/register" => match register_refusal(&body) {
            Some(why) => plain(Reply::json_status(400, json!({ "error": why }))),
            None => not_wired(asked, "server-worktrees::register_worktree"),
        },
        _ => refuse(405, "method not allowed"),
    }
}

fn absolute(value: &Value) -> Option<&str> {
    value.as_str().filter(|p| Path::new(p).is_absolute())
}

/// The shape checks of `registerWorktree`, before it asks anything of the disk.
fn register_refusal(body: &Value) -> Option<&'static str> {
    if absolute(&body["path"]).is_none() {
        return Some("path must be an absolute path");
    }
    if !body["creator"].as_str().is_some_and(|c| OTHER_CREATORS.contains(&c)) {
        return Some("creator must name the tool that made the worktree (not topics)");
    }
    let session = &body["session"];
    if !session.is_null() {
        let id_fits = session["id"].as_str().is_some_and(|id| !id.is_empty() && id.encode_utf16().count() <= 1024 && !id.chars().any(|c| c < ' '));
        let transcript = &session["transcript"];
        let transcript_fits = transcript.is_null() || absolute(transcript).is_some_and(|t| t.encode_utf16().count() <= 1024);
        if !id_fits || !transcript_fits {
            return Some("session must be {id, transcript?} with an absolute transcript path");
        }
    }
    let branch = &body["branch"];
    let branch_fits = |b: &str| (1..=200).contains(&b.len()) && b.bytes().all(|c| c.is_ascii_alphanumeric() || b"_./-".contains(&c));
    (!branch.is_null() && !branch.as_str().is_some_and(branch_fits)).then_some("branch contains invalid characters")
}

async fn placement(db: &Db, asked: &Asked<'_>) -> Answered {
    let refused = |status: u16, why: &str| plain(Reply::json_status(status, json!({ "error": why })));
    let Some(wanted) = url_param(asked.query, "project") else {
        if !url_param(asked.query, "repo").is_some_and(|r| Path::new(&r).is_absolute()) {
            return refused(400, "repo must be an absolute path");
        }
        return not_wired(asked, "server-worktrees::placement_for");
    };
    let wanted = wanted.trim().to_owned();
    if wanted.is_empty() || wanted.encode_utf16().count() > 200 {
        return refused(400, "project must be a slug or an id");
    }
    // `projectByRef`, then `roots()[0]`: the current root of `server-projects`.
    let env = asked.projects.clone();
    let found = db
        .read(move |c| {
            let project = c
                .query_row("SELECT id, slug, path FROM projects WHERE slug = ?1 OR id = ?1", [wanted], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
                })
                .optional()?;
            Ok(project.map(|(id, slug, repo)| json!({ "root": topics_server_projects::worktree_root(&env, c), "slug": slug, "projectId": id, "repo": repo })))
        })
        .await;
    match found {
        Ok(Some(body)) => plain(Reply::json_status(200, body)),
        Ok(None) => refused(404, "no such project"),
        Err(error) => failed(asked, error),
    }
}

/// `canonicalPath`: links resolved as far as the path exists.
fn canonical(path: &Path) -> PathBuf {
    let clean = topics_server_core::paths::resolve(path);
    let mut tail = Vec::new();
    let mut head = clean.as_path();
    loop {
        if let Ok(real) = std::fs::canonicalize(head) {
            return tail.iter().rev().fold(real, |at, part| at.join(part));
        }
        let (Some(parent), Some(name)) = (head.parent(), head.file_name()) else { return clean };
        tail.push(name);
        head = parent;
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
    let Some(path) = absolute(path) else {
        return plain(Reply::json_status(400, json!({ "error": "path must be an absolute path" })));
    };
    let path = canonical(Path::new(path));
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
    std::io::Read::read_exact(&mut std::fs::File::open("/dev/urandom").ok()?, &mut bytes).ok()?;
    Some(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// The collector's ports as far as this server can answer them. Not used by a
/// route or a timer yet (see the header): kept, and tested, so that wiring the
/// missing services starts from answers that keep every worktree.
#[cfg_attr(not(test), allow(dead_code))]
mod cleanup {
    use std::path::Path;
    use std::sync::Arc;

    use topics_server_core::rusqlite::{Connection, OptionalExtension};
    use topics_server_core::Db;
    use topics_server_tasks::{AddCommentArgs, TaskService};
    use topics_server_worktrees::ports::{CleanupPorts, Dirt, GcWorktree, NoteKind, TaskRef};
    use topics_server_worktrees::api::{git, real_dirt_paths, worktree_has_no_git, worktree_registration_lost, BranchState, TaskStatus};

    use super::super::review::{on_board, updated_frame};
    use super::super::tasks::Board;

    pub struct Host {
        pub db: Db,
        /// `None` without a board: the notes and the stamp are refused.
        pub board: Option<Arc<Board>>,
    }

    impl Host {
        /// One write on a card, then the card as it is now to the open boards.
        fn on_card(&self, task_id: &str, change: impl FnOnce(&TaskService) -> topics_server_tasks::Result<()> + Send + 'static) -> Result<(), String> {
            let board = self.board.clone().ok_or_else(|| missing("server-tasks::TaskService (no board)"))?;
            let id = task_id.to_string();
            let events = board.app.ctx.events.clone();
            let found = on_board(board, move |svc| {
                change(svc)?;
                svc.get(&id, None)
            })?;
            if let Some(found) = found {
                events.publish(updated_frame(&found.task));
            }
            Ok(())
        }
    }

    /// `taskOfWorktree`: through the topic, else the latest attempt not discarded.
    fn task_of(c: &Connection, worktree: &str) -> topics_server_core::rusqlite::Result<Option<(String, Option<String>, bool)>> {
        let read = |r: &topics_server_core::rusqlite::Row<'_>| Ok((r.get(0)?, r.get(1)?, r.get::<_, Option<i64>>(2)?.unwrap_or(0) != 0));
        let topic: Option<String> = c.query_row("SELECT id FROM topics WHERE worktree_id = ? LIMIT 1", [worktree], |r| r.get(0)).optional()?;
        if let Some(topic) = topic {
            let found = c.query_row("SELECT id, status, archived FROM tasks WHERE assigned_topic_id = ? LIMIT 1", [topic], read).optional()?;
            if found.is_some() {
                return Ok(found);
            }
        }
        c.query_row(
            "SELECT t.id, t.status, t.archived FROM task_attempts a JOIN tasks t ON t.id = a.task_id \
             WHERE a.worktree_id = ? AND a.state <> 'discarded' ORDER BY a.created_at DESC LIMIT 1",
            [worktree],
            read,
        )
        .optional()
    }

    fn missing(function: &str) -> String {
        format!("not wired: {function}")
    }

    impl CleanupPorts for Host {
        fn resolve_task(&self, worktree_id: &str) -> Result<Option<TaskRef>, String> {
            let found = self.db.read_blocking(|c| task_of(c, worktree_id)).map_err(|e| e.to_string())?;
            let Some((task_id, status, archived)) = found else { return Ok(None) };
            let status = match status.as_deref().unwrap_or("todo") {
                "backlog" => TaskStatus::Backlog,
                "todo" => TaskStatus::Todo,
                "in_progress" => TaskStatus::InProgress,
                "review" => TaskStatus::Review,
                "done" => TaskStatus::Done,
                other => return Err(format!("unknown task status '{other}'")),
            };
            Ok(Some(TaskRef { task_id, status, archived }))
        }
        // Turns in flight and whoever is inside a folder: nobody to ask.
        fn is_busy(&self, _task_id: &str) -> bool {
            true
        }
        fn live_inside(&self, _wt: &GcWorktree) -> bool {
            true
        }
        // The owned roots need the root setting (`server-projects::worktree_root`).
        fn foreign(&self, _wt: &GcWorktree) -> bool {
            true
        }
        /// A lock that is not Topics' own, or a list nobody can read. The
        /// `claude-code:` lift rule is not ported, so that lock holds too.
        fn locked_by_others(&self, wt: &GcWorktree) -> bool {
            let listed = git(Path::new(&wt.abs_path), &["worktree", "list", "--porcelain"]);
            if !listed.ok() {
                return true;
            }
            let Ok(own) = std::fs::canonicalize(&wt.abs_path) else { return true };
            let block = listed.stdout.split("\n\n").find(|block| {
                let path = block.lines().find_map(|l| l.strip_prefix("worktree "));
                path.is_some_and(|p| std::fs::canonicalize(p).is_ok_and(|p| p == own))
            });
            let Some(block) = block else { return true };
            block.lines().any(|l| l.strip_prefix("locked").is_some_and(|why| !why.trim_start().starts_with("topics:")))
        }
        fn disk_present(&self, abs_path: &str) -> bool {
            // What cannot be looked at counts as there.
            Path::new(abs_path).try_exists().unwrap_or(true)
        }
        /// `worktreeDirtProbe`.
        fn real_dirt(&self, abs_path: &str) -> Result<Dirt, String> {
            let path = Path::new(abs_path);
            if worktree_registration_lost(path) {
                return Ok(Dirt { unregistered: true, ..Dirt::default() });
            }
            if worktree_has_no_git(path) {
                return Ok(Dirt { no_git: true, ..Dirt::default() });
            }
            let status = git(path, &["status", "--porcelain"]);
            Ok(if status.ok() { Dirt { ok: true, paths: real_dirt_paths(&status.stdout), ..Dirt::default() } } else { Dirt::default() })
        }
        fn branch_status(&self, _wt: &GcWorktree) -> Result<BranchState, String> {
            Err(missing("server-worktrees::branch_status"))
        }
        fn head_status(&self, _wt: &GcWorktree) -> Result<BranchState, String> {
            Err(missing("server-worktrees::head_status"))
        }
        /// Unknown: the age of a card's transcript cannot be read (`CardPorts::transcript_file`),
        /// and without it a card looks older than it is.
        fn idle_days(&self, _task_id: &str) -> Option<f64> {
            None
        }
        fn abandon_after_days(&self) -> f64 {
            0.0
        }
        fn can_abandon(&self) -> bool {
            false
        }
        // `release` is there; the removal that must follow it is not, and a card
        // is not parked for a folder that would stay.
        fn abandon(&self, _task_id: &str, _wt: &GcWorktree, _reason: &str) -> Result<bool, String> {
            Err(missing("server-worktrees::delete"))
        }
        fn can_unbind(&self) -> bool {
            false
        }
        fn unbind(&self, _task_id: &str, _wt: &GcWorktree, _reason: &str, _landed: bool) -> Result<bool, String> {
            Err(missing("server-worktrees::delete"))
        }
        fn delivery_landed(&self, _task_id: &str, _wt: &GcWorktree) -> Result<Option<bool>, String> {
            Ok(None)
        }
        fn archive_branch(&self, _task_id: &str, _wt: &GcWorktree) -> Result<bool, String> {
            Err(missing("server-worktrees::archive_branch_ref"))
        }
        fn reap(&self, _worktree_id: &str) -> Result<bool, String> {
            Err(missing("server-worktrees::delete"))
        }
        fn can_free_checkout(&self) -> bool {
            false
        }
        fn free_checkout(&self, _worktree_id: &str) -> Result<bool, String> {
            Err(missing("server-worktrees::delete"))
        }
        fn own_ignored(&self, _wt: &GcWorktree) -> Result<Option<String>, String> {
            Err(missing("server-worktrees::own_ignored_at"))
        }
        fn note_on_task(&self, task_id: &str, message: &str, kind: NoteKind) {
            let once = matches!(kind, NoteKind::ServiceOnce);
            let args = AddCommentArgs {
                task_id: task_id.into(),
                author: "system".into(),
                content: message.into(),
                kind: once.then(|| "service".into()),
                once: once.then_some(true),
                ..Default::default()
            };
            if let Err(error) = self.on_card(task_id, move |svc| svc.add_comment(&args).map(drop)) {
                eprintln!("[worktree-gc] noteOnTask failed: {error}: {message}");
            }
        }
        fn stamp_delivery_branch(&self, task_id: &str, branch: &str) -> Result<(), String> {
            let (id, branch) = (task_id.to_string(), branch.to_string());
            self.on_card(task_id, move |svc| svc.set_delivery_branch(&id, &branch))
        }
        fn slim(&self, _wt: &GcWorktree) -> Result<u64, String> {
            Err(missing("server-worktrees::slim_worktree"))
        }
        // It writes a commit, and nothing can say the folder is still.
        fn can_commit_residue(&self) -> bool {
            false
        }
        fn commit_residue(&self, _wt: &GcWorktree) -> Result<bool, String> {
            Ok(false)
        }
        fn log(&self, message: &str) {
            println!("{message}");
        }
    }
}

#[cfg(test)]
mod tests {
    use std::process::Command;

    use topics_server_worktrees::ports::{CleanupPorts, GcWorktree, NoteKind};
    use topics_server_worktrees::api::{sweep_worktrees, Mode};

    use super::*;

    const TOKEN: &str = "0123456789abcdef0123456789abcdef";

    /// A folder of its own, removed when dropped.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("wt-wire-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(std::fs::canonicalize(dir).unwrap())
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn database(at: &Scratch) -> Db {
        let path = at.0.join("t.db");
        let c = Connection::open(&path).unwrap();
        c.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE schema_migrations (version INTEGER, name TEXT, applied_at TEXT);
             CREATE TABLE projects (id TEXT PRIMARY KEY, slug TEXT, path TEXT);
             INSERT INTO projects VALUES ('p', 'demo', '/nowhere');",
        )
        .unwrap();
        c.execute_batch(include_str!("../../../../server/db/migrations/017-worktrees.sql")).unwrap();
        c.execute_batch("ALTER TABLE worktrees ADD COLUMN source TEXT; ALTER TABLE worktrees ADD COLUMN session_ref TEXT;").unwrap();
        Db::new(Some(path), ["*".to_string()])
    }

    async fn add_row(db: &Db, id: &str, name: &str, path: &Path, source: Option<&str>) {
        let (id, name, path, source) = (id.to_owned(), name.to_owned(), path.to_string_lossy().into_owned(), source.map(str::to_owned));
        db.write(move |c| {
            c.execute(
                "INSERT INTO worktrees (id, project_id, name, mode, abs_path, status, created_at, updated_at, source)
                 VALUES (?, 'p', ?, 'reuse', ?, 'ready', 't', 't', ?)",
                rusqlite::params![id, name, path, source],
            )
        })
        .await
        .unwrap();
    }

    async fn call(db: &Db, method: &str, path: &str, auth: bool, body: Value) -> (u16, Value, Vec<Value>) {
        let method = Method::from_bytes(method.as_bytes()).unwrap();
        let (path, query) = path.split_once('?').unwrap_or((path, ""));
        let bearer = format!("Bearer {TOKEN}");
        let body = serde_json::to_vec(&body).unwrap();
        let asked = Asked {
            method: &method,
            path,
            query,
            host: Some("127.0.0.1:1"),
            authorization: auth.then_some(bearer.as_str()),
            guest: false,
            token: Some(TOKEN),
            body: &body,
            projects: Arc::new(topics_server_projects::Env {
                home: "/nowhere".into(),
                topics_home: "/nowhere/.topics".into(),
                worktrees_dir: Some("/nowhere/worktrees".into()),
                state_dir: "/nowhere/state".into(),
            }),
        };
        let (response, frames) = answer(db, &asked).await;
        let status = response.status().as_u16();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap(), frames)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn placement_of_a_project_by_slug() {
        let at = Scratch::new("placement");
        let db = database(&at);
        let (status, body, _) = call(&db, "GET", "/api/worktrees/placement?project=nobody", true, Value::Null).await;
        assert_eq!((status, body), (404, json!({ "error": "no such project" })));
        db.write(|c| {
            c.execute("INSERT INTO projects (id, slug, path) VALUES ('pl', 'pl-slug', '/nowhere/repo')", [])
        })
        .await
        .unwrap();
        let (status, body, _) = call(&db, "GET", "/api/worktrees/placement?project=pl-slug", true, Value::Null).await;
        assert_eq!((status, body), (200, json!({ "root": "/nowhere/worktrees", "slug": "pl-slug", "projectId": "pl", "repo": "/nowhere/repo" })));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn rename_and_refusals() {
        let at = Scratch::new("rename");
        let db = database(&at);
        add_row(&db, "a", "first", &at.0.join("a"), None).await;
        add_row(&db, "b", "second", &at.0.join("b"), None).await;
        let (status, body, frames) = call(&db, "PATCH", "/api/worktrees/a", false, json!({ "name": "renamed" })).await;
        assert_eq!((status, body["name"].as_str(), body["source"].as_str()), (200, Some("renamed"), Some("topics")));
        assert_eq!(frames[0]["type"], "worktree:updated");
        assert_eq!(call(&db, "PATCH", "/api/worktrees/a", false, json!({ "name": "Not A Name" })).await.0, 400);
        assert_eq!(call(&db, "PATCH", "/api/worktrees/a", false, json!({})).await.0, 400);
        assert_eq!(call(&db, "PATCH", "/api/worktrees/zz", false, json!({ "name": "x" })).await.0, 404);
        assert_eq!(call(&db, "PATCH", "/api/worktrees/b", false, json!({ "name": "renamed" })).await.0, 500);
        assert_eq!(call(&db, "DELETE", "/api/worktrees/zz", false, Value::Null).await.0, 404);
        let (status, body, _) = call(&db, "DELETE", "/api/worktrees/a", false, Value::Null).await;
        assert_eq!((status, body["error"].as_str()), (501, Some("not wired: server-worktrees::delete")));
        let (status, body, _) = call(&db, "POST", "/api/worktrees", false, json!({ "mode": "branch" })).await;
        assert_eq!((status, body["error"].as_str()), (400, Some("project_id required")));
        let good = json!({ "project_id": "p", "mode": "branch", "base_ref": "main" });
        let (status, body, _) = call(&db, "POST", "/api/worktrees", false, good).await;
        assert_eq!((status, body["error"].as_str()), (400, Some("Project path is not a git repository: /nowhere")));
        let (status, body, _) = call(&db, "POST", "/api/worktrees/relocate", false, json!({ "path": "relative", "action": "adopt" })).await;
        assert_eq!((status, body["error"].as_str()), (400, Some("path must be an absolute path")));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn unregister_forgets_only_a_gone_folder_of_another_tool() {
        let at = Scratch::new("unregister");
        let db = database(&at);
        let root = at.0.join("root");
        let folder = root.join("demo/theirs");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::create_dir_all(root.join(".topics-owned/demo")).unwrap();
        std::fs::write(root.join(".topics-worktree-root"), "{}").unwrap();
        let marker = root.join(".topics-owned/demo/theirs");
        std::fs::write(&marker, "{}").unwrap();
        add_row(&db, "t", "theirs", &folder, Some("codex")).await;
        add_row(&db, "o", "ours", &at.0.join("gone-ours"), None).await;
        let ask = json!({ "path": folder });

        let url = "/api/worktrees/unregister";
        assert_eq!(call(&db, "POST", url, false, ask.clone()).await.0, 401);
        assert_eq!(call(&db, "POST", url, true, ask.clone()).await.0, 409);
        assert_eq!(call(&db, "POST", url, true, json!({ "path": at.0.join("gone-ours") })).await.0, 409);
        std::fs::remove_dir(&folder).unwrap();
        let (status, body, frames) = call(&db, "POST", url, true, ask.clone()).await;
        assert_eq!((status, body), (200, json!({ "removed": true, "id": "t" })));
        assert_eq!(frames[0], json!({ "type": "worktree:deleted", "worktree": { "id": "t" }, "payload_version": 1 }));
        assert!(!marker.exists());
        assert_eq!(call(&db, "POST", url, true, ask).await.1, json!({ "removed": false, "id": null }));
    }

    #[test]
    fn the_token_is_kept_and_a_legacy_one_adopted() {
        let at = Scratch::new("token");
        let own = at.0.join("claude-hooks/hook-token");
        let made = hook_token(&own, &[]).unwrap();
        assert_eq!((made.len(), hook_token(&own, &[])), (64, Some(made)));
        let old = at.0.join("old");
        std::fs::write(&old, TOKEN).unwrap();
        assert_eq!(hook_token(&at.0.join("other/hook-token"), &[old]), Some(TOKEN.to_owned()));
    }

    fn git_in(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false"])
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    /// An app on a database with the real schema.
    fn app(at: &Scratch) -> Arc<App> {
        let data = at.0.join("data");
        let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
        drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = Ctx {
            db: Db::new(Some(topics_server_db::database_file_path(&data, false)), [topics_server_core::SOLE_WRITER.to_string()]),
            home: at.0.join("home"),
            data_dir: data,
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        App::build(ctx, at.0.clone(), 1)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_collectors_notes_and_the_branch_stamp_reach_the_card() {
        let at = Scratch::new("notes");
        let app = app(&at);
        let file = topics_server_db::database_file_path(&app.ctx.data_dir, false);
        let db = Connection::open(&file).unwrap();
        db.execute_batch("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('t1','p','x','review','x','x');").unwrap();
        let host = cleanup::Host { db: app.ctx.db.clone(), board: Some(app.services.get::<super::super::tasks::Board>()) };
        host.note_on_task("t1", "kept: unsaved work", NoteKind::ServiceOnce);
        host.note_on_task("t1", "kept: unsaved work", NoteKind::ServiceOnce);
        host.stamp_delivery_branch("t1", "topics/work").unwrap();
        let notes: (i64, String, String) =
            db.query_row("SELECT COUNT(*), author, kind FROM task_comments WHERE task_id = 't1'", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
        assert_eq!(notes, (1, "system".into(), "service".into()));
        let branch: String = db.query_row("SELECT delivery_branch FROM tasks WHERE id = 't1'", [], |r| r.get(0)).unwrap();
        assert_eq!(branch, "topics/work");
        // The card is not parked while its folder cannot be removed.
        let wt = GcWorktree { id: "w".into(), project_id: "p".into(), abs_path: "/nowhere".into(), branch_name: None, mode: Mode::Branch, source: None, created_at_ms: None };
        assert_eq!(host.abandon("t1", &wt, "idle"), Err("not wired: server-worktrees::delete".into()));
        assert!(!host.can_abandon() && !host.can_unbind());
    }

    #[test]
    fn a_pass_over_these_ports_removes_nothing_and_the_facts_are_real() {
        let at = Scratch::new("sweep");
        let repo = at.0.join("repo");
        std::fs::create_dir(&repo).unwrap();
        git_in(&repo, &["init", "-q", "-b", "main"]);
        git_in(&repo, &["commit", "-q", "--allow-empty", "-m", "first"]);
        let tree = at.0.join("tree");
        git_in(&repo, &["worktree", "add", "-q", "-b", "work", tree.to_str().unwrap()]);
        std::fs::write(tree.join("unsaved.txt"), "work").unwrap();
        let host = cleanup::Host { db: database(&at), board: None };
        let wt = GcWorktree {
            id: "w".into(),
            project_id: "p".into(),
            abs_path: tree.to_string_lossy().into_owned(),
            branch_name: Some("work".into()),
            mode: Mode::Branch,
            source: None,
            created_at_ms: None,
        };
        let summary = sweep_worktrees(&host, std::slice::from_ref(&wt), js::now_ms());
        assert_eq!((summary.kept, summary.reaped, summary.freed), (1, 0, 0));
        assert_eq!(std::fs::read_to_string(tree.join("unsaved.txt")).unwrap(), "work");

        assert_eq!(host.real_dirt(&wt.abs_path).unwrap().paths, ["unsaved.txt"]);
        assert!(!host.locked_by_others(&wt));
        git_in(&repo, &["worktree", "lock", "--reason", "topics:work", tree.to_str().unwrap()]);
        assert!(!host.locked_by_others(&wt));
        git_in(&repo, &["worktree", "unlock", tree.to_str().unwrap()]);
        git_in(&repo, &["worktree", "lock", "--reason", "someone", tree.to_str().unwrap()]);
        assert!(host.locked_by_others(&wt));
        // No tables to read the card from: an error, which keeps the worktree.
        assert!(host.resolve_task("w").is_err());
    }
}
