//! `native/server-projects` in the server without Bun: projects, checkpoints and
//! the reads of the worktrees. The writes of the worktrees are in `worktrees.rs`.

use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::DefaultBodyLimit;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::Response;
use axum::routing::{any, get};
use axum::Router;
use topics_server_chat::api::HeldTurns;
use topics_server_core::{dirs, Ctx, DbError, Reply};
use topics_server_metering::money::api::SharedProjectQuota;
use topics_server_projects as projects;
use topics_server_projects::pause;
use topics_server_providers::registry::Registry;

use crate::App;

/// Bun's own limit on a request body.
const MAX_BODY: usize = 128 * 1024 * 1024;

pub fn install(app: &Arc<App>) {
    app.services.put(Arc::new(projects::Env {
        home: app.ctx.home.clone(),
        topics_home: dirs::topics_home(),
        worktrees_dir: std::env::var("TOPICS_WORKTREES_DIR").ok(),
        state_dir: dirs::state_dir(&app.root),
    }));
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
    let answer_with = move |ctx: Ctx, method: Method, uri: Uri, body: Bytes| answer(env.clone(), ctx, method, uri, body);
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

pub fn start(_app: &Arc<App>) {}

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
            return send(&ctx, &format!("{method} {}", uri.path()), written);
        }
    }
    let response = answer(env, ctx, method, uri, body).await;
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
    let line = format!("{} {}", asked.method, asked.uri.path());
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
    send(&ctx, &line, written)
}

async fn answer(env: Arc<projects::Env>, ctx: Ctx, method: Method, uri: Uri, body: Bytes) -> Response {
    let line = format!("{method} {}", uri.path());
    let device = ctx.caller.device.clone();
    // The database, git and the disk block: `Db` runs both closures off the async threads.
    let asked = Arc::new(Asked { env, method, uri, body, device });
    let read = ctx.db.read({
        let asked = asked.clone();
        // A read that writes nothing (the icon among them) keeps off the writer.
        move |c| {
            let request = asked.request();
            Ok(match projects::handle(&asked.env, c, &request) {
                Some(reply) => Some(projects::Outcome::from(reply)),
                None if request.method == "GET" => projects::write(&asked.env, c, &request),
                None => None,
            })
        }
    });
    let outcome = match read.await {
        Ok(None) if asked.method != Method::GET => ctx.db.write(move |c| Ok(projects::write(&asked.env, c, &asked.request()))).await,
        other => other,
    };
    send(&ctx, &line, outcome)
}

/// Publishes the frames and turns the outcome into the response.
fn send(ctx: &Ctx, line: &str, outcome: Result<Option<projects::Outcome>, DbError>) -> Response {
    match outcome {
        Ok(Some(outcome)) => {
            for frame in outcome.frames {
                ctx.events.publish(frame);
            }
            respond(outcome.reply, outcome.raw)
        }
        Ok(None) => {
            eprintln!("[solo] not ported: {line}");
            Reply::error(501, &format!("not ported: {line}"))
        }
        Err(error) => {
            eprintln!("[projects] {line}: {error}");
            Reply::error(500, "Internal Server Error")
        }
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
