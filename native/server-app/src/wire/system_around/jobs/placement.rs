//! Placement triage on the server: the queue the database fills is read a few
//! seconds after a card is born or changed, the model is asked, the choices are
//! written by the card service. The routes are those of `shared/triage.ts`.

use std::collections::{BTreeMap, HashSet};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{Path, RawQuery};
use axum::http::StatusCode;
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{js, Ctx, Reply, Role};
use topics_server_providers::api::{ChatMessage, ChatRole, CompletionOptions};
use topics_server_providers::registry::registry::Registry;
use topics_server_system_around::integrations::backlog_triage::{cheap_model, triage_cards};
use topics_server_system_around::integrations::ports::Triage;
use topics_server_tasks::{Decision, TaskError, TaskService};

use super::cards::{project_dirs, Cards, MODEL_TIMEOUT_MS};
use super::follow::own_connection;
use super::timers::{every, is_primary};
use super::{e2e, quiet_skip};
use crate::wire::tasks::Board;
use crate::App;

mod published;
#[cfg(test)]
mod tests;

const FIRST_ROUND: Duration = Duration::from_secs(20);
const EVERY: Duration = Duration::from_secs(10);
/// A card is left to settle before it is read.
const SETTLE_MS: i64 = 5_000;
/// Publication changes with no card changing (a push, a tag, a deploy).
const VERSIONS_EVERY: Duration = Duration::from_secs(10 * 60);
const PER_ROUND: i64 = 200;
/// A batch the model could not read (none connected, an unreadable answer) is tried again after this.
const RETRY_MS: i64 = 2 * 60_000;
const BATCH: usize = 20;
/// The sorter's own wait before it parks a quiet card.
const QUIET_DAYS: i64 = 14;

/// The model, or what stands in for it in a test.
pub(crate) trait Judge {
    fn ask(&self, prompt: &str) -> Result<String, String>;
}

struct Model {
    app: Arc<App>,
    runtime: tokio::runtime::Handle,
}

impl Judge for Model {
    fn ask(&self, prompt: &str) -> Result<String, String> {
        let registry = self.app.services.find::<Registry>().ok_or("not wired: server-providers::Registry")?;
        let provider = registry.try_get(None).filter(|p| p.connected()).ok_or("no model connected")?;
        let options = CompletionOptions {
            model: cheap_model(provider.name()).map(str::to_string),
            timeout_ms: Some(MODEL_TIMEOUT_MS),
            isolated: Some(true),
            purpose: Some("placement-triage".into()),
            ..Default::default()
        };
        let messages = vec![ChatMessage { role: ChatRole::User, content: prompt.to_string() }];
        let answer = self.runtime.block_on(provider.complete(messages, options)).map_err(|e| e.to_string())?;
        answer.error.map_or(Ok(answer.content), Err)
    }
}

fn board_of(app: &App) -> Result<Arc<Board>, String> {
    app.services.find::<Board>().ok_or_else(|| "not wired: the board".to_string())
}

fn repo_of(app: &App, board: &Board, project: &str) -> Option<String> {
    let found = board.side(|db| db.query_row("SELECT path FROM projects WHERE id = ?", [project], |r| r.get::<_, Option<String>>(0)).optional());
    found.flatten().flatten().filter(|p| !p.is_empty()).or_else(|| project_dirs(app).into_iter().find(|d| topics_server_tasks::pure::board_base::project_id_for_path(d) == project))
}

/// The published cards of a board's open versions. Reads git: never inside a write.
fn published_of(app: &App, board: &Board, project: &str) -> Result<HashSet<String>, TaskError> {
    let finished = board.read(|s| s.triage_finished_cards(project))?;
    if finished.is_empty() {
        return Ok(HashSet::new());
    }
    let repo = repo_of(app, board, project);
    // A connection of its own: git may take long, and no pool reader waits for it.
    let db = own_connection(app).map_err(|e| TaskError::new("database", e))?;
    Ok(published::published(&db, project, repo.as_deref(), &finished)?)
}

/// Tells the screens: the board's proposals, and each card a decision wrote.
fn announce(app: &App, board: &Board, project: &str, made: &[Decision]) {
    if made.is_empty() {
        return;
    }
    let cards: HashSet<&str> = made.iter().filter_map(|d| d.task_id.as_deref()).collect();
    for id in cards {
        if let Ok(Some(detail)) = board.read(|s| s.get(id, Some(project))) {
            app.ctx.events.publish(json!({ "type": "task:updated", "projectId": project, "task": detail.task }));
        }
    }
    app.ctx.events.publish(json!({ "type": "triage:updated", "projectId": project }));
}

/// Why a batch was not read.
enum Miss {
    /// The model answered and nobody can read it: a paid try, counted.
    Unreadable,
    Failed(String),
}

impl Miss {
    fn text(self) -> String {
        match self {
            Miss::Unreadable => "the model did not answer with a JSON array".into(),
            Miss::Failed(error) => error,
        }
    }
}

/// Reads one batch and writes what it decides.
fn place(board: &Arc<Board>, judge: &dyn Judge, project: &str, ids: Vec<String>, reread: bool) -> Result<Vec<Decision>, Miss> {
    let request = board.read(|s| s.triage_request(project, &ids, reread)).map_err(|e| Miss::Failed(e.to_string()))?;
    let answer = if request.is_empty() { String::new() } else { judge.ask(&request.prompt).map_err(Miss::Failed)? };
    if !request.is_empty() && !TaskService::triage_readable(&answer) {
        return Err(Miss::Unreadable);
    }
    let project = project.to_string();
    board
        .write(move |s: &TaskService| {
            let choices = s.triage_decide(&request, &answer)?;
            let made = s.triage_execute(&project, &choices)?;
            s.triage_settled(&request)?;
            Ok(made)
        })
        .map_err(|e| Miss::Failed(e.to_string()))
}

/// Closing versions and moving their dates.
fn versions(app: &App, board: &Arc<Board>, project: &str) -> Result<Vec<Decision>, TaskError> {
    let published = published_of(app, board, project)?;
    let project = project.to_string();
    board.write(move |s| s.triage_versions(&project, &published))
}

/// The backlog sorting of a board that switched it on, for the cards that just
/// changed and the ones quiet long enough to be parked. A card stopped for a
/// written reason, or waiting to be judged a duplicate, is left where it is.
fn sort(app: &Arc<App>, board: &Arc<Board>, sorter: &dyn Triage, project: &str, changed: &[String]) -> Result<(), String> {
    let on = board.side(|db| db.query_row("SELECT backlog_triage FROM board_settings WHERE project_id = ?", [project], |r| r.get::<_, Option<i64>>(0)).optional());
    if on.flatten().flatten() != Some(1) {
        return Ok(());
    }
    let quiet_before = js::iso_time(js::now_ms() - QUIET_DAYS * 86_400_000);
    let mut ids = changed.to_vec();
    let quiet = board.side(|db| {
        db.prepare(
            "SELECT t.id FROM tasks t WHERE t.project_id = ?1 AND t.status = 'backlog' AND t.archived = 0 AND t.updated_at < ?2 \
               AND t.blocked_by_task_id IS NULL \
               AND NOT EXISTS (SELECT 1 FROM task_comments c WHERE c.task_id = t.id AND c.author != 'backlog-triage' AND c.created_at >= ?2) \
               AND NOT EXISTS (SELECT 1 FROM task_comments w WHERE w.task_id = t.id AND w.author = 'backlog-triage' \
                               AND (w.content LIKE 'Serve una persona: %' OR w.content LIKE 'Needs a person: %')) \
             ORDER BY t.updated_at LIMIT 10",
        )?
        .query_map([project, &quiet_before], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()
    });
    ids.extend(quiet.unwrap_or_default());
    let free = board
        .read(|s| {
            let doubles: HashSet<String> = s.triage_list(project, "proposed", None)?.into_iter().filter(|d| d.kind == "duplicate").filter_map(|d| d.task_id).collect();
            let mut free = Vec::new();
            for id in &ids {
                if !doubles.contains(id) && s.triage_stopped(id)?.is_none() {
                    free.push(id.clone());
                }
            }
            Ok(free)
        })
        .map_err(|e| e.to_string())?;
    if free.is_empty() {
        return Ok(());
    }
    let db = own_connection(app)?;
    triage_cards(&db, sorter, project, Some(&free)).map(drop)
}

/// One round over the queue. `settle_ms` is how long a change is left alone.
pub(crate) fn round(app: &Arc<App>, judge: &dyn Judge, sorter: Option<&dyn Triage>, settle_ms: i64) -> Result<(), String> {
    let board = board_of(app)?;
    let before = js::iso_time(js::now_ms() - settle_ms);
    let due = board.read(|s| s.triage_due(&before, PER_ROUND)).map_err(|e| e.to_string())?;
    let mut boards: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (project, id) in due {
        boards.entry(project).or_default().push(id);
    }
    for (project, ids) in boards {
        for batch in ids.chunks(BATCH) {
            // Read before the batch leaves the queue. The sorter moves cards, so it
            // stays still on the first pass; an unreadable queue counts as one.
            let first = board.read(|s| s.triage_first_pass(batch)).unwrap_or(true);
            match place(&board, judge, &project, batch.to_vec(), false) {
                Ok(made) => announce(app, &board, &project, &made),
                // The batch stays queued, for a while later.
                Err(miss) => {
                    let unreadable = matches!(miss, Miss::Unreadable);
                    eprintln!("[triage] {project}: {}", miss.text());
                    let (ids, read_before, until) = (batch.to_vec(), before.clone(), js::iso_time(js::now_ms() + RETRY_MS));
                    let held = board.write(move |s| if unreadable { s.triage_unreadable(&ids, &read_before, &until) } else { s.triage_postpone(&ids, &until) });
                    if let Err(error) = held {
                        eprintln!("[triage] {project}: {error}");
                    }
                    continue;
                }
            }
            if let Some(sorter) = sorter.filter(|_| !first) {
                if let Err(error) = sort(app, &board, sorter, &project, batch) {
                    eprintln!("[backlog-triage] {project}: {error}");
                }
            }
        }
        match versions(app, &board, &project) {
            Ok(made) => announce(app, &board, &project, &made),
            Err(error) => eprintln!("[triage] {project}: {error}"),
        }
    }
    Ok(())
}

fn all_versions(app: &Arc<App>) -> Result<(), String> {
    let board = board_of(app)?;
    for project in board.read(|s| s.triage_boards_with_versions()).map_err(|e| e.to_string())? {
        match versions(app, &board, &project) {
            Ok(made) => announce(app, &board, &project, &made),
            Err(error) => eprintln!("[triage] {project}: {error}"),
        }
    }
    Ok(())
}

/// A round over every open card of a board, asked for by name. With `dry` nothing
/// is written and the answer says what would be.
pub(crate) fn run_board(app: &Arc<App>, judge: &dyn Judge, project: &str, dry: bool) -> Result<Value, String> {
    let board = board_of(app)?;
    let ids = board.read(|s| s.triage_open_cards(project)).map_err(|e| e.to_string())?;
    let (mut decisions, mut choices) = (Vec::new(), Vec::new());
    for batch in ids.chunks(BATCH) {
        if dry {
            let request = board.read(|s| s.triage_request(project, batch, true)).map_err(|e| e.to_string())?;
            if request.is_empty() {
                continue;
            }
            let answer = judge.ask(&request.prompt)?;
            choices.extend(board.read(|s| s.triage_decide(&request, &answer)).map_err(|e| e.to_string())?);
        } else {
            decisions.extend(place(&board, judge, project, batch.to_vec(), true).map_err(Miss::text)?);
        }
    }
    let (unplaced, moved) = if dry {
        let (preview, unplaced, moved) = board.read(|s| s.triage_preview(project, &choices)).map_err(|e| e.to_string())?;
        decisions = preview;
        (unplaced, moved)
    } else {
        decisions.extend(versions(app, &board, project).map_err(|e| e.to_string())?);
        announce(app, &board, project, &decisions);
        (board.read(|s| s.triage_unplaced(project)).map_err(|e| e.to_string())?, 0)
    };
    Ok(json!({ "dryRun": dry, "decisions": decisions, "openWithoutVersion": unplaced, "stoppedMoved": moved }))
}

/// A person's decision on a proposal.
pub(crate) fn decide(app: &Arc<App>, project: &str, id: &str, action: &str, body: &Value) -> Result<Value, TaskError> {
    let board = board_of(app).map_err(|e| TaskError::new("database", e))?;
    let (project, id, by) = (project.to_string(), id.to_string(), "user".to_string());
    let made = match action {
        "accept" | "correct" => {
            let value = (action == "correct").then(|| body["value"].clone());
            if value.as_ref().is_some_and(|v| !v.is_object()) {
                return Err(TaskError::new("invalid_input", "value is required"));
            }
            let closing = board.read(|s| s.triage_list(&project, "proposed", None))?.iter().any(|d| d.id == id && d.kind == "close_version");
            let published = if closing { published_of(app, &board, &project)? } else { HashSet::new() };
            let (p, i) = (project.clone(), id.clone());
            board.write(move |s| s.triage_accept(&p, &i, value.as_ref(), &by, &published))?
        }
        "reject" => {
            let why = body["why"].as_str().map(str::to_string);
            let (p, i) = (project.clone(), id.clone());
            board.write(move |s| s.triage_reject(&p, &i, why.as_deref(), &by))?
        }
        "undo" => {
            let (p, i) = (project.clone(), id.clone());
            board.write(move |s| s.triage_undo(&p, &i, &by))?
        }
        _ => return Err(TaskError::new("not_found", "unknown action")),
    };
    announce(app, &board, &project, std::slice::from_ref(&made));
    Ok(json!({ "decision": made }))
}

fn refused(error: &TaskError) -> Response {
    let status = match error.code.as_str() {
        "not_found" => StatusCode::NOT_FOUND,
        "conflict" | "invalid_transition" => StatusCode::CONFLICT,
        "invalid_input" => StatusCode::BAD_REQUEST,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    };
    Reply::json_status(status.as_u16(), json!({ "error": error.message, "code": error.code }))
}

fn guest(ctx: &Ctx) -> Option<Response> {
    (ctx.caller.role == Some(Role::Guest)).then(|| Reply::json_status(403, json!({ "error": "not shared", "code": "not_shared" })))
}

/// The database, git and the model block: off the threads that move bytes.
async fn blocking(job: impl FnOnce() -> Result<Value, TaskError> + Send + 'static) -> Response {
    match tokio::task::spawn_blocking(job).await {
        Ok(Ok(body)) => Reply::json(body),
        Ok(Err(error)) => refused(&error),
        Err(error) => Reply::error(500, &error.to_string()),
    }
}

fn list(app: &App, project: &str, query: Option<&str>) -> Result<Value, TaskError> {
    let pairs: BTreeMap<&str, &str> = query.unwrap_or_default().split('&').filter_map(|p| p.split_once('=')).collect();
    let state = pairs.get("state").copied().unwrap_or("proposed");
    let board = board_of(app).map_err(|e| TaskError::new("database", e))?;
    let items = board.read(|s| s.triage_list(project, state, pairs.get("taskId").copied()))?;
    let modes = board.read(|s| s.triage_modes(project))?;
    Ok(json!({ "items": items, "modes": modes }))
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let (listed, ran, decided) = (app.clone(), app.clone(), app.clone());
    Router::new()
        .route(
            "/api/boards/{projectId}/triage",
            get(move |ctx: Ctx, Path(project): Path<String>, RawQuery(query): RawQuery| {
                let app = listed.clone();
                async move {
                    match guest(&ctx) {
                        Some(refusal) => refusal,
                        None => blocking(move || list(&app, &project, query.as_deref())).await,
                    }
                }
            }),
        )
        .route(
            "/api/boards/{projectId}/triage/run",
            post(move |ctx: Ctx, Path(project): Path<String>, body: Bytes| {
                let app = ran.clone();
                async move {
                    let dry = serde_json::from_slice::<Value>(&body).is_ok_and(|b| b["dryRun"] == true);
                    let runtime = tokio::runtime::Handle::current();
                    match guest(&ctx) {
                        Some(refusal) => refusal,
                        None => blocking(move || {
                            let judge = Model { app: app.clone(), runtime };
                            run_board(&app, &judge, &project, dry).map_err(|e| TaskError::new("internal", e))
                        })
                        .await,
                    }
                }
            }),
        )
        .route(
            "/api/boards/{projectId}/triage/{id}/{action}",
            post(move |ctx: Ctx, Path((project, id, action)): Path<(String, String, String)>, body: Bytes| {
                let app = decided.clone();
                async move {
                    let body = serde_json::from_slice::<Value>(&body).unwrap_or_default();
                    match guest(&ctx) {
                        Some(refusal) => refusal,
                        None => blocking(move || decide(&app, &project, &id, &action, &body)).await,
                    }
                }
            }),
        )
}

/// The model call is paid: the e2e server skips it, and only the server that may
/// resume runs it.
pub(super) fn start(app: &Arc<App>) {
    if e2e() || quiet_skip("placement triage (model call)") {
        return;
    }
    let weak: Weak<App> = Arc::downgrade(app);
    let runtime = tokio::runtime::Handle::current();
    let mut checked: Option<Instant> = None;
    every(FIRST_ROUND, EVERY, move || {
        let Some(app) = weak.upgrade().filter(|app| is_primary(app)) else { return };
        let judge = Model { app: app.clone(), runtime: runtime.clone() };
        let sorter = Cards { app: app.clone(), runtime: runtime.clone() };
        if let Err(error) = round(&app, &judge, Some(&sorter), SETTLE_MS) {
            eprintln!("[triage] round failed: {error}");
        }
        if checked.is_none_or(|at| at.elapsed() >= VERSIONS_EVERY) {
            checked = Some(Instant::now());
            if let Err(error) = all_versions(&app) {
                eprintln!("[triage] versions: {error}");
            }
        }
    });
}
