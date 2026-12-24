//! Slice S7, machine, usage and dashboards: `native/server-machine` behind HTTP.
//! The library decides every answer (and says what it leaves to Bun); here are
//! the request off the wire, the database it reads and the response onto it.

use std::sync::{Arc, OnceLock};

use axum::body::Body;
use axum::extract::Request;
use axum::http::{header, HeaderValue};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use topics_server_core::{Ctx, Reply, Slice};
use topics_server_machine::slice::{self, State};
use topics_server_machine::Env;

/// The bodies these routes read are a few fields.
const MAX_BODY: usize = 1024 * 1024;

#[derive(Default)]
struct Shared {
    /// The queue of heavy commands and the cache of the proxy's rows.
    state: State,
    env: OnceLock<Env>,
}

#[derive(Default)]
pub struct Machine(Arc<Shared>);

impl Slice for Machine {
    fn id(&self) -> &str {
        "machine"
    }

    fn router(&self) -> Router<Ctx> {
        let on_get = || {
            let shared = self.0.clone();
            get(move |ctx: Ctx, req: Request| answer(shared, ctx, req))
        };
        let on_post = || {
            let shared = self.0.clone();
            post(move |ctx: Ctx, req: Request| answer(shared, ctx, req))
        };
        Router::new()
            .route("/api/heavy-slot", on_get())
            .route("/api/heavy-slot/acquire", on_post())
            .route("/api/heavy-slot/renew", on_post())
            .route("/api/heavy-slot/release", on_post())
            .route("/api/topics-check", on_get())
            // Bun ignores empty segments.
            .route("/api/mail-rules", on_get())
            .route("/api/mail-rules/", on_get())
            .route("/api/mail-rules/actions", on_get())
            .route("/api/mail-rules/actions/", on_get())
            .route("/api/system/engine-log", on_get())
            .route("/api/quota-readings", on_get())
            .route("/api/hub-usage", on_get())
            .route("/api/hub-usage.csv", on_get())
    }
}

async fn answer(shared: Arc<Shared>, ctx: Ctx, req: Request) -> Response {
    let failed = || Reply::error(500, "Internal server error");
    let Some(route) = slice::claim(req.method().as_str(), req.uri().path()) else { return Reply::error(404, "Not Found") };
    let query = req.uri().query().unwrap_or_default().to_owned();
    let Ok(body) = axum::body::to_bytes(req.into_body(), MAX_BODY).await else { return Reply::error(413, "Payload Too Large") };
    // The database, the files and the calls out block: off the threads that move bytes.
    let answered = tokio::task::spawn_blocking(move || {
        let env = shared.env.get_or_init(|| Env { user_home: ctx.home.clone(), ..Env::from_process() });
        let request = slice::Request { query: &query, body: &body };
        slice::answer(&shared.state, env, route, &request, &|run| {
            let read = ctx.db.read_blocking(|db| {
                run(db);
                Ok(())
            });
            if let Err(error) = read {
                eprintln!("[front] machine: {error}");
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
