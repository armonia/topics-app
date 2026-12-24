//! `native/server-machine` in the server without Bun: the queue of heavy
//! commands, the self-check round's reading, the mail rules, the engine log, the
//! quota readings and the hub's usage.
//!
//! The library decides the reads; the writes of the mail rules are those of
//! `server-attention` (the owner of the rules), which this process may now run
//! because there is no second writer of `mail_rules` left.

use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::Request;
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::response::Response;
use axum::routing::{any, get, post, MethodRouter};
use axum::Router;
use topics_server_core::{Ctx, Reply};
use topics_server_machine::slice::{self, State};
use topics_server_machine::Env;

use crate::App;

mod mail_rules;

/// The bodies these routes read are a few fields.
const MAX_BODY: usize = 1024 * 1024;
/// The board's poll in Bun, which is what keeps its CPU figure recent.
const SAMPLE_EVERY: Duration = Duration::from_secs(15);

struct Host {
    /// Also in the registry: the one queue of heavy commands of this process.
    state: Arc<State>,
    env: Env,
}

pub fn install(app: &Arc<App>) {
    app.services.put::<State>(Arc::new(State::default()));
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let env = Env { user_home: app.ctx.home.clone(), ..Env::from_process() };
    let host = Arc::new(Host { state: app.services.get::<State>(), env });
    let on_get = || {
        let host = host.clone();
        only(get(move |ctx: Ctx, req: Request| answer(host, ctx, req)))
    };
    let on_post = || {
        let host = host.clone();
        only(post(move |ctx: Ctx, req: Request| answer(host, ctx, req)))
    };
    let rules = || {
        let host = host.clone();
        any(move |ctx: Ctx, req: Request| mail_rules_route(host, ctx, req))
    };
    Router::new()
        .route("/api/heavy-slot", on_get())
        .route("/api/heavy-slot/acquire", on_post())
        .route("/api/heavy-slot/renew", on_post())
        .route("/api/heavy-slot/release", on_post())
        .route("/api/topics-check", on_get())
        .route("/api/mail-rules", rules())
        .route("/api/mail-rules/", rules())
        .route("/api/mail-rules/{*rest}", rules())
        .route("/api/system/engine-log", on_get())
        .route("/api/quota-readings", on_get())
        .route("/api/hub-usage", on_get())
        .route("/api/hub-usage.csv", on_get())
}

pub fn start(app: &Arc<App>) {
    let state = app.services.get::<State>();
    tokio::spawn(async move {
        let mut beat = tokio::time::interval(SAMPLE_EVERY);
        loop {
            beat.tick().await;
            state.sample_pressure();
        }
    });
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

async fn mail_rules_route(host: Arc<Host>, ctx: Ctx, req: Request) -> Response {
    // Bun ignores empty segments.
    let parts: Vec<String> = req.uri().path()["/api/mail-rules".len()..].split('/').filter(|p| !p.is_empty()).map(str::to_owned).collect();
    let parts: Vec<&str> = parts.iter().map(String::as_str).collect();
    match (req.method().clone(), parts.as_slice()) {
        (Method::GET, [] | ["actions"]) => answer(host, ctx, req).await,
        (Method::POST, []) => mail_rules::create(&host.env, ctx, body(req).await).await,
        (Method::PATCH, [id]) => {
            let id = (*id).to_owned();
            mail_rules::update(&host.env, ctx, &id, body(req).await).await
        }
        (Method::DELETE, [id]) => mail_rules::remove(ctx, id).await,
        _ => not_found(),
    }
}

/// `readJsonObject`: anything that is not an object reads as `{}`.
async fn body(req: Request) -> serde_json::Value {
    let bytes = axum::body::to_bytes(req.into_body(), MAX_BODY).await.unwrap_or_default();
    serde_json::from_slice::<serde_json::Value>(&bytes).ok().filter(serde_json::Value::is_object).unwrap_or_else(|| serde_json::json!({}))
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
