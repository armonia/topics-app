//! The reads of `server/routes/nodes.ts` on `/api/nodes/{runs,delegated-runs}/:id`.
//! The host has checked who calls (see `nodes` in `lib.rs`); only `GET` gets here.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::types::ValueRef;
use rusqlite::{Connection, OptionalExtension, Row};
use serde_json::{json, Map, Value};

use crate::{coded, json_answer, match_one, repo, Answer, Body, Env, Request};

/// A column as `bun:sqlite` hands it to `JSON.stringify`.
pub(crate) fn column(row: &Row, name: &str) -> rusqlite::Result<Value> {
    Ok(match row.get_ref(name)? {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(n) => json!(n),
        // JavaScript has one number type: a whole real prints without a point.
        ValueRef::Real(f) if f.fract() == 0.0 && f.abs() < 9e15 => json!(f as i64),
        ValueRef::Real(f) => json!(f),
        ValueRef::Text(t) => json!(String::from_utf8_lossy(t)),
        ValueRef::Blob(_) => Value::Null,
    })
}

fn or_zero(value: Value) -> Value {
    if value.is_null() {
        json!(0)
    } else {
        value
    }
}

/// The mirrors still open here, each with the card it stands for on the primary.
/// A guest's run answers only to its own credential: it is not listed.
pub(crate) fn open_mirrors(db: &Connection) -> rusqlite::Result<Vec<Value>> {
    let mut read = db.prepare(
        "SELECT id, substr(claude_task_id, length('node-run:') + 1) AS origin FROM tasks \
         WHERE claude_task_id LIKE 'node-run:%' AND claude_task_id NOT LIKE 'node-run:delegated:%' \
         AND status != 'done' AND COALESCE(archived, 0) = 0",
    )?;
    let found = read.query_map([], |r| Ok(json!({ "runId": column(r, "id")?, "originTaskId": column(r, "origin")? })))?;
    found.collect()
}

/// The part of a task these routes use.
struct Task {
    id: String,
    project: String,
    topic: Option<String>,
    machine: Option<String>,
    status: Value,
    dispatch_state: Value,
    dispatch_error: Value,
    delivery_branch: Option<String>,
    delivery_commit: Value,
    stat: Value,
    archived: bool,
    requires: Value,
    usage: Value,
}

fn task(db: &Connection, id: &str) -> rusqlite::Result<Option<Task>> {
    db.query_row("SELECT * FROM tasks WHERE id = ?", [id], |r| {
        let (files, added, removed) =
            (column(r, "delivery_files_changed")?, column(r, "delivery_insertions")?, column(r, "delivery_deletions")?);
        let stat = if files.is_null() || added.is_null() || removed.is_null() {
            Value::Null
        } else {
            json!({ "filesChanged": files, "insertions": added, "deletions": removed })
        };
        Ok(Task {
            id: r.get("id")?,
            project: r.get::<_, Option<String>>("project_id")?.unwrap_or_default(),
            topic: r.get("assigned_topic_id")?,
            machine: r.get("machine_id")?,
            status: column(r, "status")?,
            dispatch_state: column(r, "dispatch_state")?,
            dispatch_error: column(r, "dispatch_error")?,
            delivery_branch: r.get("delivery_branch")?,
            delivery_commit: column(r, "delivery_commit")?,
            stat,
            archived: !matches!(r.get_ref("archived")?, ValueRef::Null | ValueRef::Integer(0)),
            requires: requires(r.get_ref("requires").ok()),
            usage: json!({
                "tokens": or_zero(column(r, "agent_tokens")?),
                "cacheReadTokens": or_zero(column(r, "agent_cache_read_tokens")?),
                "costCents": or_zero(column(r, "agent_cost_cents")?),
            }),
        })
    })
    .optional()
}

/// `requiresFromColumn`: the declared tokens, sorted, or null when the column does not parse.
fn requires(column: Option<ValueRef>) -> Value {
    let Some(ValueRef::Text(raw)) = column else { return Value::Null };
    let Ok(items) = serde_json::from_slice::<Vec<String>>(raw) else { return Value::Null };
    let mut tokens: Vec<&str> = items.iter().map(|t| t.trim()).collect();
    if !tokens.iter().all(|t| is_capability_token(t)) {
        return Value::Null;
    }
    tokens.sort_unstable();
    tokens.dedup();
    json!(tokens)
}

fn is_capability_token(token: &str) -> bool {
    let named = |name: &str, max: usize, first: fn(u8) -> bool, rest: fn(u8) -> bool| {
        name.len() <= max && name.bytes().next().is_some_and(first) && name.bytes().skip(1).all(rest)
    };
    match token.split_once(':') {
        Some(("os", os)) => matches!(os, "macos" | "linux" | "windows"),
        Some(("tool", name)) => named(
            name,
            64,
            |b| b.is_ascii_lowercase() || b.is_ascii_digit(),
            |b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._+-".contains(&b),
        ),
        Some(("secret", name)) => {
            named(name, 128, |b| b.is_ascii_alphanumeric(), |b| b.is_ascii_alphanumeric() || b"._/-".contains(&b))
        }
        _ => false,
    }
}

struct Comment {
    created_at: String,
    media: Value,
    json: Value,
}

fn comments(db: &Connection, task: &str) -> rusqlite::Result<Vec<Comment>> {
    let mut stmt = db.prepare("SELECT * FROM task_comments WHERE task_id = ? ORDER BY created_at ASC")?;
    let rows = stmt.query_map([task], |r| {
        let kind = match r.get::<_, Option<String>>("kind")?.as_deref() {
            Some(k @ ("status" | "review-note" | "service" | "delivery")) => k.to_string(),
            _ => "comment".to_string(),
        };
        let media = r
            .get::<_, Option<String>>("media")?
            .filter(|m| !m.is_empty())
            .and_then(|m| serde_json::from_str::<Value>(&m).ok())
            .unwrap_or_else(|| json!([]));
        let created_at: String = r.get::<_, Option<String>>("created_at")?.unwrap_or_default();
        let mut out = Map::new();
        out.insert("id".into(), column(r, "id")?);
        out.insert("author".into(), column(r, "author")?);
        out.insert("content".into(), column(r, "content")?);
        out.insert("kind".into(), json!(kind));
        out.insert("createdAt".into(), column(r, "created_at")?);
        out.insert("media".into(), media.clone());
        Ok(Comment { created_at, media, json: Value::Object(out) })
    })?;
    rows.collect()
}

struct Delivery {
    worktree: Option<repo::Worktree>,
    branch: Option<String>,
    commit: Value,
    reason: Option<String>,
}

fn delivery(db: &Connection, env: &Env, task: &Task) -> rusqlite::Result<Delivery> {
    let worktree = repo::worktree_of_task(db, &env.hostname, &task.id, task.topic.as_deref(), task.machine.as_deref())?;
    let reason = repo::head_mismatch(worktree.as_ref());
    let (branch, commit) = match reason {
        Some(_) => (None, Value::Null),
        None => (task.delivery_branch.clone(), task.delivery_commit.clone()),
    };
    Ok(Delivery { worktree, branch, commit, reason })
}

enum Confined {
    /// The route has to write a revocation: Bun's, the writer of that table.
    Forward,
    Missing,
    Run(Box<Task>),
}

struct Binding {
    authorization: String,
    capability: String,
    project: String,
    machine: String,
    repository: String,
}

/// `storedDelegatedBinding`: the run still says what its authorization says.
fn binding(db: &Connection, run: &str) -> Result<Option<Binding>, ()> {
    const COLUMNS: [(&str, &str); 10] = [
        ("capability_id", "capability_id"),
        ("subject_person_id", "subject_person_id"),
        ("subject_device_id", "subject_device_id"),
        ("machine_id", "machine_id"),
        ("repository_key", "repository_key"),
        ("model", "model"),
        ("effort", "effort"),
        ("max_duration_minutes", "max_duration_minutes"),
        ("max_attempts", "max_attempts"),
        ("fanout", "fanout"),
    ];
    let same = COLUMNS.map(|(run, auth)| format!("n.{run} IS a.{auth}")).join(" AND ");
    let sql = format!(
        "SELECT n.authorization_id, n.capability_id, n.project_id, n.machine_id, n.repository_key, ({same}) AS same,
            n.expires_at, n.revoked_at, n.deadline_at, a.revoked_at AS a_revoked_at, a.expires_at AS a_expires_at
         FROM delegated_node_runs n JOIN delegated_node_authorizations a ON a.id = n.authorization_id
         WHERE n.run_id = ?"
    );
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    let row = db
        .query_row(&sql, [run], |r| {
            let past = |at: Option<i64>| at.is_some_and(|at| at <= now);
            let revoked_here = r.get::<_, Option<i64>>("revoked_at")?.is_some();
            let dead = revoked_here
                || r.get::<_, Option<i64>>("a_revoked_at")?.is_some()
                || past(r.get("deadline_at")?)
                || past(r.get("expires_at")?)
                || past(r.get("a_expires_at")?);
            Ok((
                r.get::<_, bool>("same")?,
                dead,
                revoked_here,
                Binding {
                    authorization: r.get("authorization_id")?,
                    capability: r.get("capability_id")?,
                    project: r.get("project_id")?,
                    machine: r.get("machine_id")?,
                    repository: r.get("repository_key")?,
                },
            ))
        })
        .optional()
        .unwrap_or(None);
    match row {
        None | Some((false, ..)) => Ok(None),
        // The first one to see a dead run records it; after that it is only dead.
        Some((_, true, false, _)) => Err(()),
        Some((_, true, true, _)) => Ok(None),
        Some((_, false, _, binding)) => Ok(Some(binding)),
    }
}

/// Is this binding dead with nobody having recorded it yet?
pub(crate) fn binding_is_newly_dead(db: &Connection, run: &str) -> bool {
    binding(db, run).is_err()
}

pub(crate) fn repository_authorized(db: &Connection, machine: &str, repository: &str) -> bool {
    db.query_row(
        "SELECT 1 FROM machine_repository_authorizations WHERE machine_id = ? AND repository_key = ? AND revoked_at IS NULL LIMIT 1",
        [machine, repository],
        |_| Ok(()),
    )
    .optional()
    .is_ok_and(|row| row.is_some())
}

/// The id and board id of a run this delegated credential may touch.
pub(crate) fn confined_task(db: &Connection, req: &Request, run: &str) -> rusqlite::Result<Option<(String, String)>> {
    Ok(match confined_run(db, req, run)? {
        Confined::Run(task) => Some((task.id, task.project)),
        _ => None,
    })
}

/// The run a delegated credential may read: its own, on the authorized repository.
fn confined_run(db: &Connection, req: &Request, run: &str) -> rusqlite::Result<Confined> {
    let binding = match binding(db, run) {
        Err(()) => return Ok(Confined::Forward),
        Ok(None) => return Ok(Confined::Missing),
        Ok(Some(binding)) => binding,
    };
    let authorized = repository_authorized(db, &binding.machine, &binding.repository);
    if req.identity.delegated_authorization_id.as_deref() != Some(binding.authorization.as_str())
        || (req.header)("x-topics-delegated-capability").as_deref() != Some(binding.capability.as_str())
        || !authorized
    {
        return Ok(Confined::Missing);
    }
    let Some(task) = task(db, run)? else { return Ok(Confined::Missing) };
    if repo::store_id(db, &task.project) != repo::store_id(db, &binding.project) {
        return Ok(Confined::Missing);
    }
    let Some(path) = repo::project_path(db, &task.project)? else { return Ok(Confined::Missing) };
    if repo::origin_of(&path).as_deref() != Some(binding.repository.as_str()) {
        return Ok(Confined::Missing);
    }
    Ok(Confined::Run(Box::new(task)))
}

fn not_found() -> Answer {
    coded(404, "run not found", "not_found")
}

/// `URLSearchParams.get`: the first value.
fn query_value(query: Option<&str>, name: &str) -> Option<String> {
    url::form_urlencoded::parse(query?.as_bytes()).find(|(k, _)| k == name).map(|(_, v)| v.into_owned())
}

fn report(db: &Connection, env: &Env, req: &Request, task: Task, confined: bool) -> rusqlite::Result<Answer> {
    let since = query_value(req.query, "since").filter(|s| !s.is_empty());
    let thread: Vec<Value> = comments(db, &task.id)?
        .into_iter()
        .filter(|c| since.as_deref().is_none_or(|since| c.created_at.as_str() >= since))
        .map(|c| c.json)
        .collect();
    let path = repo::project_path(db, &task.project)?;
    let delivery = delivery(db, env, &task)?;
    let facts = match &path {
        Some(path) => repo::delivery_facts(path, delivery.branch.as_deref()),
        None => repo::Facts { base_sha: None, commit_count: 0 },
    };
    let alive = match task.status.as_str() {
        Some("in_progress") => repo::alive_at(delivery.worktree.as_ref().map(|w| w.path.as_str())),
        _ => None,
    };
    let mut body = Map::new();
    let mut put = |key: &str, value: Value| body.insert(key.into(), value);
    put("runId", json!(task.id));
    put("status", task.status);
    put("dispatchState", task.dispatch_state);
    put("dispatchError", task.dispatch_error);
    put("comments", Value::Array(thread));
    put("deliveryBranch", json!(delivery.branch));
    put("deliveryCommit", delivery.commit);
    put("baseSha", json!(facts.base_sha));
    put("commitCount", json!(facts.commit_count));
    put("stat", task.stat);
    put("reason", json!(delivery.reason));
    put("archived", json!(task.archived));
    // The delegated report does not carry the card's needs.
    if !confined {
        put("requires", task.requires);
        put("questions", json!(questions(db, &task.id)));
    }
    put("usage", task.usage);
    put("aliveAt", json!(alive));
    Ok(json_answer(200, Value::Object(body)))
}

/// `None` when the route has to be Bun's.
fn bundle(db: &Connection, env: &Env, task: &Task) -> rusqlite::Result<Option<Answer>> {
    let Some(path) = repo::project_path(db, &task.project)? else {
        return Ok(Some(coded(409, "project of the run has no checkout", "repo_unresolved")));
    };
    let branch = delivery(db, env, task)?.branch.filter(|b| !b.is_empty());
    // It would be read by git as an option.
    if branch.as_deref().is_some_and(|b| b.starts_with('-')) {
        return Ok(Some(coded(400, "invalid delivery branch", "invalid_input")));
    }
    let facts = repo::delivery_facts(&path, branch.as_deref());
    let empty = || json_answer(200, json!({ "empty": true, "baseSha": facts.base_sha }));
    let (Some(branch), Some(base), true) = (branch, facts.base_sha.clone().filter(|s| !s.is_empty()), facts.commit_count > 0) else {
        return Ok(Some(empty()));
    };
    let args = ["-C", &path, "bundle", "create", "-", &format!("refs/heads/{branch}"), "--not", &base].map(String::from);
    Ok(Some(Answer {
        status: 200,
        headers: vec![
            ("content-type", "application/octet-stream".into()),
            ("x-topics-base-sha", base),
            ("x-topics-delivery-branch", branch),
        ],
        body: Body::Git(args.to_vec()),
    }))
}

/// `getMimeType` of `server/utils.ts`.
fn mime_type(path: &Path) -> String {
    let extension = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    let mime = match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "opus" => "audio/opus",
        "pdf" => "application/pdf",
        "json" => "application/json",
        "txt" => "text/plain",
        "md" => "text/markdown",
        "csv" => "text/csv",
        "html" => "text/html",
        "css" => "text/css",
        "js" => "application/javascript",
        "zip" => "application/zip",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        _ => "application/octet-stream",
    };
    if mime.starts_with("text/") || mime == "application/json" || mime == "application/javascript" {
        format!("{mime}; charset=utf-8")
    } else {
        mime.to_string()
    }
}

/// What the run's agent asks while it works.
fn questions(db: &Connection, id: &str) -> Vec<Value> {
    topics_server_core::card_questions::card_questions_for(db, &[id.to_string()]).remove(id).unwrap_or_default().open
}

/// Does one of these questions show this picture?
fn asks_with(questions: &[Value], wanted: &str) -> bool {
    questions.iter().any(|q| {
        let of_question = q["images"].as_array().into_iter().flatten();
        let of_options = q["options"].as_array().into_iter().flatten().map(|o| &o["image"]);
        of_question.chain(of_options).any(|image| image == wanted)
    })
}

/// One attachment of the run's own thread, by its exact path. `None`: Bun's.
fn media(db: &Connection, req: &Request, task: Option<&Task>, cwd: Option<&Path>) -> rusqlite::Result<Option<Answer>> {
    let Some(task) = task else { return Ok(Some(not_found())) };
    let wanted = query_value(req.query, "path").unwrap_or_default();
    let named = comments(db, &task.id)?.iter().any(|c| c.media.as_array().is_some_and(|list| list.iter().any(|m| m.as_str() == Some(&wanted))));
    let attached = !wanted.is_empty() && (named || asks_with(&questions(db, &task.id), &wanted));
    if !attached {
        return Ok(Some(coded(403, "not attached to this run", "forbidden")));
    }
    let mut path = PathBuf::from(&wanted);
    // A relative path is relative to Bun's own directory, and Bun serves a range of a file itself.
    if (!path.is_absolute() && cwd.is_none()) || (req.header)("range").is_some() {
        return Ok(None);
    }
    if let Some(cwd) = cwd {
        path = cwd.join(path);
    }
    let path = path.as_path();
    Ok(Some(match std::fs::metadata(path) {
        Ok(meta) if meta.is_file() => Answer {
            status: 200,
            headers: vec![("content-type", mime_type(path))],
            body: Body::File(path.to_path_buf()),
        },
        _ => coded(404, "not found", "not_found"),
    }))
}

enum Read {
    Report,
    Bundle,
    Media,
}

pub(crate) fn route(db: &Connection, env: &Env, req: &Request) -> rusqlite::Result<Option<Answer>> {
    route_from(db, env, req, None)
}

/// [`route`] with the directory relative attachment paths are read from.
pub(crate) fn route_from(db: &Connection, env: &Env, req: &Request, cwd: Option<&Path>) -> rusqlite::Result<Option<Answer>> {
    let confined = req.pathname.starts_with("/api/nodes/delegated-runs");
    let base = if confined { "/api/nodes/delegated-runs/:id" } else { "/api/nodes/runs/:id" };
    let routes = [("/bundle", Read::Bundle), ("/media", Read::Media), ("", Read::Report)];
    let found = routes
        .into_iter()
        .find_map(|(tail, read)| match_one(req.pathname, &format!("{base}{tail}")).map(|id| (id, read)));
    let Some((id, read)) = found else { return Ok(None) };

    let run = if confined {
        match confined_run(db, req, &id)? {
            Confined::Forward => return Ok(None),
            Confined::Missing => None,
            Confined::Run(task) => Some(*task),
        }
    } else {
        task(db, &id)?
    };
    match (read, run) {
        (Read::Media, run) => media(db, req, run.as_ref(), cwd),
        (_, None) => Ok(Some(not_found())),
        (Read::Bundle, Some(task)) => bundle(db, env, &task),
        (Read::Report, Some(task)) => report(db, env, req, task, confined).map(Some),
    }
}
