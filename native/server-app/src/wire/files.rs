//! `native/server-files` in the server without Bun: the one `ServerHost` and the
//! watchers (both in the registry, where the HTTP adapter of `server-rs` and the
//! neighbours find them), and the routes that need another crate: the standing
//! media cleanup and the commit message. The rest is mounted by `server-rs`
//! (`solo_files.rs`), which reads multipart bodies and streams files.

use std::path::{Component, Path};
use std::sync::{Arc, Weak};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{RawQuery, Request};
use axum::http::{HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};
use tokio::runtime::Handle;
use topics_server_chat_around::ports::TopicPorts;
use topics_server_chat_around::utils::topics::{save_single_topic, topic_by_id};
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::{self, Connection};
use topics_server_core::{dirs, Ctx, Db, Reply};
use topics_server_files as files;
use topics_server_files::host::{recorded_paths, ServerHost};
use topics_server_files::watch::{TreeWatch, Watchers};
use topics_server_providers::registry::Registry as Providers;
use topics_server_providers::{ChatMessage, ChatRole, CompletionOptions};
use topics_server_review::ci::api::{github_gate, Lane};
use topics_server_shared::server::canonical_project_path::canonical_project_path;
use topics_server_system_around::housekeeping::media_cleanup as cleanup;
use topics_server_system_around::housekeeping::ports::ProjectWatchHost;
use topics_server_system_around::housekeeping::watcher::ProjectWatchers;

use crate::App;

mod home;

/// How long the commit message waits for its model.
const MODEL_WAIT: Duration = Duration::from_secs(30);

/// Bun's own limit on a request body.
const MAX_BODY: usize = 128 * 1024 * 1024;

/// May a paired device name `dir`, to bind a chat to it or to run something in it?
/// Only inside a known project, by its real path: the boundary of the file routes.
/// Callers ask for a device without the agent token; this computer is never asked.
pub(crate) fn device_may_name(app: &App, dir: &str) -> bool {
    let Some(host) = app.services.find::<ServerHost>() else { return false };
    let real = canonical_project_path(dir, &app.ctx.home.to_string_lossy());
    // A missing piece keeps the `..` after it as written, and would climb out once it appears.
    let climbs = Path::new(&real).components().any(|part| part == Component::ParentDir);
    !climbs && files::project_path(&*host, &real).is_some()
}

pub fn install(app: &Arc<App>) {
    let db = app.ctx.db.clone();
    let recorded = move || {
        db.read_blocking(recorded_paths).unwrap_or_else(|error| {
            eprintln!("[files] project folders: {error}");
            Vec::new()
        })
    };
    let mut host = ServerHost::new(dirs::state_dir(&app.root), dirs::app_data_dir(), dirs::topics_home(), app.ctx.home.clone(), recorded);
    // The bucket is the process's: the other network git calls share it. Called
    // from the blocking threads the library runs on.
    host.gate = Some(Box::new(|| {
        let runtime = Handle::try_current().map_err(|e| e.to_string())?;
        runtime.block_on(github_gate().acquire(Lane::High))
    }));
    host.topics = Some(Box::new(Topics { db: app.ctx.db.clone() }));
    app.services.put(Arc::new(host));

    let settings = app.ctx.db.clone();
    files::set_git_switch(move || settings.read_blocking(|db| Ok(git_in_process(db))).unwrap_or(true));

    let events = app.ctx.events.clone();
    let watchers = Watchers::new(move |frame| events.publish(frame));
    let trees = ProjectWatchers::new(
        Arc::new(TreeHost { watchers: Arc::downgrade(&watchers), home: files::paths::text(&app.ctx.home) }),
        |path, _| files::invalidate_file_tree(Path::new(path)),
    );
    watchers.set_tree_watch(Box::new(Trees(trees)));
    app.services.put(watchers);
}

/// `nativeGitStatusEnabled` of the synced settings; on where nothing says otherwise.
fn git_in_process(db: &Connection) -> bool {
    let saved = db.query_row("SELECT value FROM ui_state WHERE key = 'settings'", [], |r| r.get::<_, String>(0));
    let settings: Value = saved.ok().and_then(|value| serde_json::from_str(&value).ok()).unwrap_or_default();
    settings["nativeGitStatusEnabled"].as_bool().unwrap_or(true)
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let providers = app.clone();
    let (preview, set, run) = (paths_of(app), paths_of(app), paths_of(app));
    let watching = app.clone();
    Router::new()
        .route(
            "/api/media-cleanup",
            get(move |ctx: Ctx, RawQuery(query): RawQuery| cleanup_preview(ctx, preview.clone(), query))
                .put(move |req: Request| cleanup_set(set.clone(), req))
                .post(move |ctx: Ctx| cleanup_run(ctx, run.clone())),
        )
        .route("/api/git/known", get(move || known_statuses(watching.clone())))
        .route("/api/git/ai-commit-message", post(move |ctx: Ctx, req: Request| commit_message(providers.clone(), ctx, req)))
        .merge(home::router(app))
}

/// What the watchers already computed: no path to ask for, no git to run.
async fn known_statuses(app: Arc<App>) -> Response {
    let statuses = app.services.find::<Watchers>().map(|w| w.known()).unwrap_or_default();
    (StatusCode::OK, [("content-type", "application/json"), ("cache-control", "no-store")], json!({ "statuses": statuses }).to_string()).into_response()
}

/// The watchers start on the first request for a folder, as in Bun, and the
/// standing cleanup's timer belongs to the crate that ports it.
pub fn start(_app: &Arc<App>) {}

struct Trees(ProjectWatchers<TreeHost>);

impl TreeWatch for Trees {
    fn watch(&self, path: &str) {
        self.0.watch(path);
    }
    fn unwatch(&self, path: &str) {
        self.0.unwatch(path);
    }
    fn health(&self) -> (usize, Option<serde_json::Value>) {
        (self.0.watched_paths().len(), self.0.last_error())
    }
    fn watched(&self) -> Vec<String> {
        self.0.watched_paths()
    }
}

struct TreeHost {
    watchers: Weak<Watchers>,
    home: String,
}

impl ProjectWatchHost for TreeHost {
    fn reaches_protected_app_data(&self, path: &str) -> bool {
        topics_server_agents_around::api::reaches_protected_app_data(path, &self.home)
    }
    fn invalidate_git_cache(&self, path: &str) -> u64 {
        self.watchers.upgrade().map_or(0, |w| w.invalidate(Path::new(path)))
    }
    fn git_ignores(&self, path: &str, changed: &[std::path::PathBuf]) -> bool {
        topics_server_files::all_ignored(Path::new(path), changed)
    }
    // The library's status cache is short-lived with or without a watcher.
    fn set_git_status_watcher(&self, _path: &str, _active: bool) {}
    fn refresh_git_status(&self, path: &str, generation: u64) {
        if let Some(watchers) = self.watchers.upgrade() {
            watchers.refresh(Path::new(path), generation);
        }
    }
    fn broadcast(&self, frame: Value) {
        if let Some(watchers) = self.watchers.upgrade() {
            watchers.publish(frame);
        }
    }
}

// --- the topic store, for context files ---------------------------------------

/// Saving a topic reads nothing these answer: they only shape what is shown.
struct Unshown;

impl TopicPorts for Unshown {
    fn global_orchestrator_topic_ids(&self, _: &Connection) -> rusqlite::Result<Vec<String>> {
        Ok(Vec::new())
    }
    fn limited_chat_keys(&self, _: &Connection) -> rusqlite::Result<Vec<String>> {
        Ok(Vec::new())
    }
    fn chat_tools(&self, _: &Connection, _: &str) -> rusqlite::Result<Option<Vec<String>>> {
        Ok(None)
    }
}

struct Topics {
    db: Db,
}

impl Topics {
    /// `saveSingleTopic` after a change of the context files. Blocking threads only.
    fn change(&self, id: &str, change: impl FnOnce(&mut Vec<Value>) + Send + 'static) -> Result<(), String> {
        let id = id.to_owned();
        let runtime = Handle::try_current().map_err(|e| e.to_string())?;
        let saved = self.db.write(move |db| {
            let Some(mut topic) = topic_by_id(db, &Unshown, &id)? else { return Ok(()) };
            let mut list = topic["contextFiles"].as_array().cloned().unwrap_or_default();
            change(&mut list);
            topic["contextFiles"] = Value::Array(list);
            topic["updatedAt"] = iso_time(now_ms()).into();
            save_single_topic(db, &topic)
        });
        runtime.block_on(saved).map_err(|e| e.to_string())
    }
}

impl files::ContextTopics for Topics {
    fn topic(&self, id: &str) -> Result<files::ContextTopic, String> {
        let id = id.to_owned();
        self.db
            .read_blocking(move |db| {
                if !db.prepare("SELECT 1 FROM topics WHERE id = ?1")?.exists([&id])? {
                    return Ok(files::ContextTopic::Missing);
                }
                // As Bun: a lookup that fails grants no role.
                let coordinator = db
                    .prepare("SELECT 1 FROM global_orchestrator_sessions WHERE scope = 'global' AND topic_id = ?1")
                    .and_then(|mut found| found.exists([&id]))
                    .unwrap_or(false);
                Ok(if coordinator { files::ContextTopic::Coordinator } else { files::ContextTopic::Ordinary })
            })
            .map_err(|e| e.to_string())
    }
    fn add_file(&self, id: &str, path: &str) -> Result<(), String> {
        let path = Value::from(path);
        self.change(id, move |list| list.push(path))
    }
    fn remove_file(&self, id: &str, path: &str) -> Result<(), String> {
        let path = path.to_owned();
        self.change(id, move |list| list.retain(|f| f.as_str() != Some(path.as_str())))
    }
}

// --- the standing media cleanup (`/api/media-cleanup`) -------------------------

fn paths_of(app: &App) -> cleanup::MediaCleanupPaths {
    let data = dirs::app_data_dir();
    let uploads_dir = dirs::state_dir(&app.root).join("uploads");
    cleanup::MediaCleanupPaths { media_dir: data.join("media"), uploads_dir, data_dir: data }
}

async fn blocking(work: impl FnOnce() -> Response + Send + 'static) -> Response {
    tokio::task::spawn_blocking(work).await.unwrap_or_else(|_| Reply::error(500, "Internal Server Error"))
}

async fn cleanup_preview(ctx: Ctx, paths: cleanup::MediaCleanupPaths, query: Option<String>) -> Response {
    blocking(move || {
        let rule = cleanup::read_cleanup_rule(&paths);
        // The rule alone, without walking and hashing the folder: the Settings index asks it on every visit.
        if query.is_some_and(|q| q.split('&').any(|pair| pair == "only=rule")) {
            return Reply::json(json!({ "rule": rule }));
        }
        let enabled = cleanup::CleanupRule { enabled: true, ..rule.clone() };
        let now = now_ms() as f64;
        let verdicts = match ctx.db.read_blocking(|db| cleanup::preview_cleanup(db, &paths, &enabled, now)) {
            Ok(verdicts) => verdicts,
            Err(error) => return Reply::error(500, &format!("preview failed: {error}")),
        };
        let log = cleanup::read_cleanup_log(&cleanup::cleanup_log_file(&paths.data_dir));
        Reply::json(json!({
            "rule": rule,
            "pending": &verdicts[..verdicts.len().min(500)],
            "pendingCount": verdicts.len(),
            "pendingBytes": verdicts.iter().map(|v| v.size).sum::<u64>(),
            "lastRun": log["runs"].as_array().and_then(|runs| runs.last()),
        }))
    })
    .await
}

async fn cleanup_set(paths: cleanup::MediaCleanupPaths, req: Request) -> Response {
    let Ok(body) = axum::body::to_bytes(req.into_body(), MAX_BODY).await else { return Reply::error(413, "Payload Too Large") };
    blocking(move || {
        let rule = cleanup::normalize_rule(&serde_json::from_slice(&body).unwrap_or(Value::Null));
        match cleanup::write_cleanup_rule(&paths, &rule) {
            Ok(()) => Reply::json(json!({ "rule": rule })),
            Err(error) => Reply::error(500, &error.to_string()),
        }
    })
    .await
}

async fn cleanup_run(ctx: Ctx, paths: cleanup::MediaCleanupPaths) -> Response {
    blocking(move || {
        let trash = |path: &Path| topics_server_system_around::api::move_to_trash(path, true).ok;
        let now = now_ms();
        match ctx.db.read_blocking(|db| Ok(cleanup::run_media_cleanup(db, &paths, now, trash))) {
            Ok(Ok(report)) => Reply::json(json!({ "ran": report.is_some(), "report": report })),
            Ok(Err(error)) => Reply::error(500, &error),
            Err(error) => Reply::error(500, &error.to_string()),
        }
    })
    .await
}

// --- the commit message (`/api/git/ai-commit-message`) --------------------------

fn respond(reply: files::Response) -> Response {
    let mut response = Response::new(Body::from(reply.body));
    *response.status_mut() = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    for (name, value) in reply.headers {
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(&value)) {
            response.headers_mut().append(name, value);
        }
    }
    response
}

async fn commit_message(app: Arc<App>, _ctx: Ctx, req: Request) -> Response {
    let Ok(body) = axum::body::to_bytes(req.into_body(), MAX_BODY).await else { return Reply::error(413, "Payload Too Large") };
    let Some(host) = app.services.find::<ServerHost>() else { return Reply::error(500, "Internal Server Error") };
    let asked = files::Request {
        method: "POST".into(),
        path: "/api/git/ai-commit-message".into(),
        query: Vec::new(),
        headers: Vec::new(),
        body: files::Body::Bytes(body.to_vec()),
    };
    let drafted = tokio::task::spawn_blocking(move || files::commit::draft(host.as_ref(), &asked)).await;
    let draft = match drafted {
        Ok(Ok(draft)) => draft,
        Ok(Err(refusal)) => return respond(refusal),
        Err(_) => return Reply::error(500, "Internal Server Error"),
    };
    let providers = app.services.get::<Providers>();
    let provider = match providers.get(Some("claude-code")) {
        Ok(provider) => provider,
        Err(error) => return Reply::error(500, &format!("AI commit message error: {error}")),
    };
    let messages = vec![
        ChatMessage { role: ChatRole::System, content: draft.system },
        ChatMessage { role: ChatRole::User, content: draft.user },
    ];
    let options = CompletionOptions { model: Some(files::commit::MODEL.into()), purpose: Some(files::commit::PURPOSE.into()), ..Default::default() };
    let failed = |status, error: &str, code: &str| Reply::json_status(status, json!({ "error": error, "code": code, "fallbackMessage": draft.fallback }));
    let Ok(answered) = tokio::time::timeout(MODEL_WAIT, provider.complete(messages, options)).await else {
        return failed(504, "The model did not answer in time", "timeout");
    };
    match answered.ok().filter(|r| r.error.is_none()).and_then(|r| files::commit::usable_message(&r.content)) {
        Some(message) => Reply::json(json!({ "message": message, "source": "ai" })),
        None => failed(503, "The model produced no message", "provider_failed"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_saved_switch_decides_who_reads_the_git_status() {
        let db = Connection::open_in_memory().unwrap();
        assert!(git_in_process(&db));
        db.execute_batch("CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT)").unwrap();
        for (saved, on) in [("{}", true), (r#"{"nativeGitStatusEnabled":false}"#, false), (r#"{"nativeGitStatusEnabled":true}"#, true), ("broken", true)] {
            db.execute("INSERT OR REPLACE INTO ui_state VALUES ('settings', ?1)", [saved]).unwrap();
            assert_eq!(git_in_process(&db), on, "{saved}");
        }
    }
}
