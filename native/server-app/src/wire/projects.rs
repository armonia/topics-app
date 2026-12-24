//! `native/server-projects` in the server without Bun: projects, checkpoints and
//! the reads of the worktrees. The writes of the worktrees are in `worktrees.rs`.

use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::DefaultBodyLimit;
use axum::http::{header, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::Response;
use axum::routing::{any, get, on, MethodFilter};
use axum::Router;
use topics_server_core::{dirs, Ctx, Reply};
use topics_server_projects as projects;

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
    let answer_with = move |ctx: Ctx, method: Method, uri: Uri, body: Bytes| answer(env.clone(), ctx, method, uri, body);
    let reads_and_writes = any(answer_with.clone());
    // Only these methods here: the others of `/api/worktrees` belong to `worktrees.rs`.
    let worktree_reads = get(answer_with.clone());
    let checkpoints = on(MethodFilter::GET.or(MethodFilter::POST), answer_with);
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

async fn answer(env: Arc<projects::Env>, ctx: Ctx, method: Method, uri: Uri, body: Bytes) -> Response {
    let line = format!("{method} {}", uri.path());
    let device = ctx.caller.device.clone();
    // The database, git and the disk block: `Db` runs both closures off the async threads.
    let asked = Arc::new(Asked { env, method, uri, body, device });
    let read = ctx.db.read({
        let asked = asked.clone();
        move |c| Ok(projects::handle(&asked.env, c, &asked.request()))
    });
    let outcome = match read.await {
        Ok(Some(reply)) => Ok(Some(projects::Outcome::from(reply))),
        Ok(None) => ctx.db.write(move |c| Ok(projects::write(&asked.env, c, &asked.request()))).await,
        Err(error) => Err(error),
    };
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
