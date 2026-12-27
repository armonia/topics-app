//! `native/server-machine` in the server without Bun: the self-check round's
//! reading, the engine log, the health report of the agents' system
//! (`machine/health.rs`), the quota readings and the hub's usage. `/api/heavy-slot*` is served by `wire/capacity` (the one queue of the
//! process) and `/api/mail-rules*` by `wire/attention/mail`, so they are not
//! mounted here.

use std::sync::Arc;

use axum::body::Body;
use axum::extract::Request;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::Response;
use axum::routing::{get, MethodRouter};
use axum::Router;
use topics_server_core::{Ctx, Reply};
use topics_server_machine::slice::{self, State};
use topics_server_machine::Env;

use crate::App;

mod health;
mod self_check;

/// The bodies these routes read are a few fields.
const MAX_BODY: usize = 1024 * 1024;

struct Host {
    /// The cache of the proxy's rows.
    state: State,
    env: Env,
}

pub fn install(_app: &Arc<App>) {}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let env = Env { user_home: app.ctx.home.clone(), ..Env::from_process() };
    let host = Arc::new(Host { state: State::default(), env });
    let on_get = || {
        let host = host.clone();
        only(get(move |ctx: Ctx, req: Request| answer(host, ctx, req)))
    };
    Router::new()
        .route("/api/system/agents-health", health::route(app, host.env.clone()))
        .route("/api/topics-check", on_get())
        .route("/api/system/engine-log", on_get())
        .route("/api/quota-readings", on_get())
        .route("/api/hub-usage", on_get())
        .route("/api/hub-usage.csv", on_get())
}

/// The self-check round and the daily reading: after the listeners are bound.
pub fn start(app: &Arc<App>) {
    self_check::start(app);
}

/// What Bun says when no router takes a path with that method.
fn not_found() -> Response {
    let mut response = Response::new(Body::from("Not Found"));
    *response.status_mut() = StatusCode::NOT_FOUND;
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain;charset=utf-8"));
    response
}

/// Without this a wrong method falls to the stand-in of Bun and answers 501.
fn only(route: MethodRouter<Ctx>) -> MethodRouter<Ctx> {
    route.fallback(|| async { not_found() })
}

async fn answer(host: Arc<Host>, ctx: Ctx, req: Request) -> Response {
    let failed = || Reply::error(500, "Internal server error");
    let Some(route) = slice::claim(req.method().as_str(), req.uri().path()) else { return not_found() };
    let query = req.uri().query().unwrap_or_default().to_owned();
    let Ok(body) = axum::body::to_bytes(req.into_body(), MAX_BODY).await else { return Reply::error(413, "Payload Too Large") };
    // The database, the files and the calls out block: off the threads that move bytes.
    let answered = tokio::task::spawn_blocking(move || {
        let request = slice::Request { query: &query, body: &body };
        slice::answer(&host.state, &host.env, route, &request, &|run| {
            let read = ctx.db.read_blocking(|db| {
                run(db);
                Ok(())
            });
            if let Err(error) = read {
                eprintln!("[machine] {error}");
            }
        })
    })
    .await;
    match answered {
        Ok(slice::Reply { status, body: slice::Body::Json(value) }) => Reply::json_status(status, value),
        Ok(slice::Reply { status: _, body: slice::Body::Csv(text) }) => {
            let mut response = Response::new(Body::from(text));
            response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/csv; charset=utf-8"));
            response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            response
        }
        Err(_) => failed(),
    }
}
