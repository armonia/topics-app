//! `native/server-projects` in the server without Bun: projects, checkpoints and
//! the reads of the worktrees. The writes of the worktrees are in `worktrees.rs`.
//!
//! What a write leaves to the host goes to its owner at the moment of use: a
//! project row to the hub, window by window; a deleted project's folder to the
//! file watchers; the icons served to the watch this file ticks.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::DefaultBodyLimit;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::Router;
use serde_json::Value;
use topics_server_chat::api::HeldTurns;
use topics_server_core::{dirs, Ctx, DbError, Reply};
use topics_server_files::watch::Watchers;
use topics_server_hub::local::LocalHub;
use topics_server_metering::money::api::SharedProjectQuota;
use topics_server_projects as projects;
use topics_server_projects::{pause, IconChange, IconWatch};
use topics_server_prompt::service::PromptService;
use topics_server_providers::registry::Registry;

use crate::App;

/// Bun's own limit on a request body.
const MAX_BODY: usize = 128 * 1024 * 1024;

/// How often the icons the windows draw are looked at again.
const ICON_CHECK: Duration = Duration::from_secs(2);

pub fn install(app: &Arc<App>) {
    app.services.put(Arc::new(projects::Env {
        home: app.ctx.home.clone(),
        topics_home: dirs::topics_home(),
        worktrees_dir: std::env::var("TOPICS_WORKTREES_DIR").ok(),
        state_dir: dirs::state_dir(&app.root),
    }));
    app.services.put(Arc::new(IconWatch::default()));
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let env = app.services.get::<projects::Env>();
    let host = app.clone();
    // The quota routes, the session defaults and the icon need a neighbour or the
    // request's headers.
    let project_answer = {
        let env = env.clone();
        move |ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes| project(host.clone(), env.clone(), ctx, method, uri, headers, body)
    };
    let other = app.clone();
    let answer_with = move |ctx: Ctx, method: Method, uri: Uri, body: Bytes| answer(other.clone(), env.clone(), ctx, method, uri, body);
    let reads_and_writes = any(project_answer);
    // Only these methods here: the others of `/api/worktrees` belong to `worktrees.rs`.
    let worktree_reads = get(answer_with.clone());
    // Every method: the refusal of the global coordinator covers the whole namespace.
    let checkpoints = any(answer_with);
    Router::new()
        .route("/api/projects", reads_and_writes.clone())
        .route("/api/projects/{id}", reads_and_writes.clone())
        .route("/api/projects/{id}/{action}", reads_and_writes.clone())
        .route("/api/projects/{id}/quota/{action}", reads_and_writes)
        .route("/api/worktrees", worktree_reads.clone())
        .route("/api/worktrees/{id}", worktree_reads)
        .route("/api/topics/{id}/checkpoints", checkpoints.clone())
        .route("/api/topics/{id}/checkpoints/{index}/{action}", checkpoints.clone())
        .route("/api/topics/{id}/turn-checkpoints", checkpoints.clone())
        .route("/api/topics/{id}/turn-checkpoints/{action}", checkpoints)
        .layer(DefaultBodyLimit::max(MAX_BODY))
}

pub fn start(app: &Arc<App>) {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        eprintln!("[projects] no runtime: the project icons are not watched");
        return;
    };
    let app = Arc::downgrade(app);
    runtime.spawn(async move {
        loop {
            tokio::time::sleep(ICON_CHECK).await;
            let Some(app) = app.upgrade() else { return };
            let Some(watch) = app.services.find::<IconWatch>() else { return };
            // With no window there is nobody to tell: one that connects asks the versions itself.
            if watch.is_empty() || app.services.find::<LocalHub>().is_none_or(|hub| hub.client_count() == 0) {
                continue;
            }
            match tokio::task::spawn_blocking(move || watch.check()).await {
                Ok(changes) => push_icons(&app, changes).await,
                Err(error) => eprintln!("[projects] the icon check stopped: {error}"),
            }
        }
    });
}

/// `project:icon` carries a path: only to who sees the project (`broadcastToProjectViewers`).
async fn push_icons(app: &Arc<App>, changes: Vec<IconChange>) {
    if changes.is_empty() {
        return;
    }
    let Some(hub) = app.services.find::<LocalHub>() else {
        eprintln!("[projects] project:icon not sent: not wired: hub::LocalHub");
        return;
    };
    let db = app.ctx.db.clone();
    let sent = tokio::task::spawn_blocking(move || {
        for change in changes {
            match db.read_blocking(|c| Ok(change.frame(c))) {
                Ok((frame, project)) => hub.broadcast_to_project_viewers(&frame, &project),
                Err(error) => eprintln!("[projects] project:icon not sent: {error}"),
            }
        }
    });
    if let Err(error) = sent.await {
        eprintln!("[projects] project:icon not sent: {error}");
    }
}

struct Asked {
    env: Arc<projects::Env>,
    method: Method,
    uri: Uri,
    body: Bytes,
    device: Option<String>,
}

impl Asked {
    fn request(&self) -> projects::Request<'_> {
        projects::Request {
            method: self.method.as_str(),
            path: self.uri.path(),
            query: self.uri.query().unwrap_or(""),
            body: &self.body,
            device_id: self.device.as_deref(),
        }
    }
}

/// What a neighbour adds to a `/api/projects` request.
async fn project(app: Arc<App>, env: Arc<projects::Env>, ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let asked = Arc::new(Asked { env: env.clone(), method: method.clone(), uri: uri.clone(), body: body.clone(), device: ctx.caller.device.clone() });
    if let Some(route) = pause::route(method.as_str(), uri.path()) {
        return quota(app, ctx, asked, matches!(route, pause::QuotaRoute::Pause(_))).await;
    }
    if method == Method::PUT && uri.path().ends_with("/session-defaults") {
        if let Some(registry) = app.services.find::<Registry>() {
            let names: Vec<String> = registry.list().into_iter().map(|p| p.name).collect();
            let written = ctx.db.write(move |c| Ok(projects::session_defaults_put(&asked.request(), c, &names))).await;
            return send(&app, &ctx, &method, &uri, written).await;
        }
    }
    let response = answer(app, env, ctx, method, uri, body).await;
    revalidated(&headers, response)
}

/// `If-None-Match` of the icon: its entity tag answers 304 without the bytes.
fn revalidated(asked: &HeaderMap, response: Response) -> Response {
    let tag = response.headers().get(header::ETAG);
    if response.status() != StatusCode::OK || tag.is_none() || asked.get(header::IF_NONE_MATCH) != tag {
        return response;
    }
    let mut unchanged = Response::new(Body::empty());
    *unchanged.status_mut() = StatusCode::NOT_MODIFIED;
    for name in [header::ETAG, header::CACHE_CONTROL] {
        if let Some(value) = response.headers().get(&name) {
            unchanged.headers_mut().insert(name, value.clone());
        }
    }
    unchanged
}

/// The quota routes: the points come from the metering reading when it is
/// wired, and a pause that closes releases the turns held for the project.
async fn quota(app: Arc<App>, ctx: Ctx, asked: Arc<Asked>, shown: bool) -> Response {
    let reading = app.services.find::<SharedProjectQuota>();
    let meter = match reading.clone() {
        // The count reads the database and the transcripts: off the async threads.
        // A window that only shows the pause takes the last reading; a click waits for a new one.
        Some(reading) => {
            let counted = tokio::task::spawn_blocking(move || {
                let now = topics_server_core::js::now_ms() as f64;
                if shown { reading.shared(now) } else { reading.fresh(now) }
            });
            pause::Meter::Read(counted.await.ok().flatten().map(|r| r.data))
        }
        None => pause::Meter::NotWired,
    };
    let (method, uri) = (asked.method.clone(), asked.uri.clone());
    let written = ctx.db.write(move |c| Ok(pause::handle(&asked.env, c, &asked.request(), &meter))).await;
    let mut effects = pause::Effects::default();
    let written = written.map(|answer| {
        answer.map(|(outcome, after)| {
            effects = after;
            outcome
        })
    });
    if effects.forget_reading {
        if let Some(reading) = reading {
            reading.forget();
        }
    }
    // Without the chat wired nothing holds a turn, so there is nothing to release.
    if let (Some(project), Some(held)) = (effects.resumed, app.services.find::<HeldTurns>()) {
        tokio::task::spawn_blocking(move || held.fire_project_resumed(&project));
    }
    send(&app, &ctx, &method, &uri, written).await
}

async fn answer(app: Arc<App>, env: Arc<projects::Env>, ctx: Ctx, method: Method, uri: Uri, body: Bytes) -> Response {
    let device = ctx.caller.device.clone();
    // The database, git and the disk block: `Db` runs both closures off the async threads.
    let asked = Arc::new(Asked { env, method: method.clone(), uri: uri.clone(), body, device });
    // `activeStreams`: a restore is refused while the chat is writing.
    let prompt = app.services.find::<PromptService>();
    let streaming = move |session: &str| prompt.as_ref().is_some_and(|p| p.streams().is_streaming(session).is_some());
    let read = ctx.db.read({
        let asked = asked.clone();
        // A read that writes nothing (the icon among them) keeps off the writer.
        let streaming = streaming.clone();
        move |c| {
            let request = asked.request();
            Ok(match projects::handle(&asked.env, c, &request) {
                Some(reply) => Some(projects::Outcome::from(reply)),
                None if request.method == "GET" => projects::write_while(&asked.env, c, &request, &streaming),
                None => None,
            })
        }
    });
    let outcome = match read.await {
        Ok(None) if asked.method != Method::GET => {
            ctx.db.write(move |c| Ok(projects::write_while(&asked.env, c, &asked.request(), &streaming))).await
        }
        other => other,
    };
    send(&app, &ctx, &method, &uri, outcome).await
}

/// Gives each owner what the write left to it and turns the outcome into the response.
async fn send(app: &Arc<App>, ctx: &Ctx, method: &Method, uri: &Uri, outcome: Result<Option<projects::Outcome>, DbError>) -> Response {
    match outcome {
        Ok(Some(mut outcome)) => {
            let watch = app.services.find::<IconWatch>();
            let changed: Vec<IconChange> = outcome.icons.drain(..).filter_map(|seen| watch.as_ref().map(|w| w.observe(seen))).flatten().collect();
            if let (Some(folder), Some(watchers)) = (outcome.unwatch.take(), app.services.find::<Watchers>()) {
                watchers.unwatch(Path::new(&folder));
            }
            publish(app, ctx, outcome.frames, outcome.project).await;
            push_icons(app, changed).await;
            respond(outcome.reply, outcome.raw)
        }
        // A read the crate claims and could not answer: the database or git failed.
        Ok(None) if projects::claims(method.as_str(), uri.path()) => {
            eprintln!("[projects] {method} {}: no answer", uri.path());
            Reply::error(500, "Internal Server Error")
        }
        // No such route: Bun's own 404.
        Ok(None) => (StatusCode::NOT_FOUND, "Not Found").into_response(),
        Err(error) => {
            eprintln!("[projects] {method} {}: {error}", uri.path());
            Reply::error(500, "Internal Server Error")
        }
    }
}

/// The frames for everyone, then the project row, which the hub cuts window by
/// window. Both straight to the hub when there is a row, to keep their order.
async fn publish(app: &Arc<App>, ctx: &Ctx, frames: Vec<Value>, project: Option<(&'static str, Value)>) {
    let hub = app.services.find::<LocalHub>();
    let (Some((kind, row)), Some(hub)) = (&project, hub) else {
        // Without the hub a row would reach whoever must not see it: withheld.
        if let Some((kind, _)) = project {
            eprintln!("[projects] {kind} not sent: not wired: hub::LocalHub::broadcast_project");
        }
        for frame in frames {
            ctx.events.publish(frame);
        }
        return;
    };
    let (kind, row) = (*kind, row.clone());
    let sent = tokio::task::spawn_blocking(move || {
        for frame in frames {
            hub.broadcast_to_all(frame);
        }
        hub.broadcast_project(kind, &row);
    });
    if let Err(error) = sent.await {
        eprintln!("[projects] {kind} not sent: {error}");
    }
}

fn respond(reply: projects::Reply, raw: Option<projects::Raw>) -> Response {
    if let Some(raw) = raw {
        let mut response = Response::new(Body::from(raw.bytes));
        *response.status_mut() = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        for (name, value) in raw.headers {
            if let Ok(value) = HeaderValue::from_str(&value) {
                response.headers_mut().insert(HeaderName::from_static(name), value);
            }
        }
        return response;
    }
    if !reply.refusal {
        return Reply::json_status(reply.status, reply.body);
    }
    let mut response = Response::new(Body::from(topics_server_core::js::stringify(&reply.body)));
    *response.status_mut() = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    response
}
