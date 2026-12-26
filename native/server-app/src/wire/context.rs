//! `native/server-context` in the server without Bun: its routes, plus the ones
//! Bun kept because their answer lived in its memory (the live context, the
//! assembled envelope and its snapshots).

mod envelope;
mod host;

use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::{Path as Segment, RawQuery};
use axum::http::{Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::Router;
use topics_server_context::{Paths, Request, State};
use topics_server_core::{Ctx, Reply, Role};

use crate::App;

/// The paths `server-context` answers for itself.
const OWN: &[&str] = &[
    "/api/context",
    "/api/context/cost",
    "/api/memory",
    "/api/memory/{*rest}",
    "/api/handoffs",
    "/api/handoffs/next",
    "/api/memory-stores",
    "/api/memory-stores/{*rest}",
    "/api/harness-startup",
    "/api/harness-startup/{*rest}",
    "/api/tool-sources",
    "/api/tool-sources/{*rest}",
];

/// The folders of the routes, from the environment as Bun reads it.
pub(crate) fn paths(app: &App) -> Paths {
    Paths::resolve(app.ctx.home.clone(), app.ctx.data_dir.clone(), |name| std::env::var(name).ok())
}

pub fn install(app: &Arc<App>) {
    app.services.put(Arc::new(State::default()));
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let mut router = Router::new();
    for path in OWN {
        let app = app.clone();
        router = router.route(
            path,
            any(move |ctx: Ctx, method: Method, uri: Uri, RawQuery(query): RawQuery, body: Bytes| {
                own(app.clone(), ctx, method, uri, query, body)
            }),
        );
    }
    let (live, analyze, preview, snapshots) = (app.clone(), app.clone(), app.clone(), app.clone());
    router
        .route("/api/context/live", get(move |RawQuery(query): RawQuery| envelope::live(live.clone(), query)))
        .route("/api/context/analyze", get(move |RawQuery(query): RawQuery| envelope::analyze(analyze.clone(), query)))
        .route(
            "/api/topics/{id}/context-preview",
            get(move |Segment(id): Segment<String>, RawQuery(query): RawQuery| envelope::preview(preview.clone(), id, query)),
        )
        .route(
            "/api/topics/{id}/context-snapshots",
            get({
                let app = snapshots.clone();
                move |Segment(id): Segment<String>| envelope::snapshots(app.clone(), id)
            })
            .delete(move |Segment(id): Segment<String>| envelope::clear_snapshots(snapshots.clone(), id)),
        )
}

pub fn start(_app: &Arc<App>) {}

fn not_found() -> Response {
    (StatusCode::NOT_FOUND, "Not Found").into_response()
}

async fn own(app: Arc<App>, ctx: Ctx, method: Method, uri: Uri, query: Option<String>, body: Bytes) -> Response<Body> {
    let request = Request {
        method: method.as_str().to_string(),
        path: uri.path().to_string(),
        query: query.unwrap_or_default(),
        body: body.to_vec(),
        guest: ctx.caller.role == Some(Role::Guest),
    };
    let state = app.services.get::<State>();
    let answered = tokio::task::spawn_blocking(move || state.handle(&host::Host::new(app), &request)).await;
    match answered {
        Ok(Some(reply)) => Reply::json_status(reply.status, reply.body),
        Ok(None) => not_found(),
        Err(error) => Reply::error(500, &error.to_string()),
    }
}
