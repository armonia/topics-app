//! `native/server-context` in the server without Bun: its routes, plus the ones
//! Bun kept because their answer lived in its memory (the live context, the
//! assembled envelope and its snapshots).

mod envelope;
mod host;

use std::sync::Arc;
use std::time::Duration;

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

/// `tool-sources.ts`: the first round of the usage scan waits, and each later
/// one is a short, capped batch.
const SCAN_FIRST: Duration = Duration::from_secs(5);
const SCAN_EVERY: Duration = Duration::from_secs(60);

/// The index behind `GET /api/tool-sources` is filled here: a request only reads it.
fn scan_tool_usage(app: &Arc<App>, first: Duration) {
    let weak = Arc::downgrade(app);
    tokio::spawn(async move {
        tokio::time::sleep(first).await;
        loop {
            let Some(app) = weak.upgrade() else { return };
            let round = tokio::task::spawn_blocking(move || app.services.get::<State>().scan_tool_usage(&paths(&app)));
            if let Err(error) = round.await {
                eprintln!("[tool-sources] scan round stopped: {error}");
            }
            tokio::time::sleep(SCAN_EVERY).await;
        }
    });
}

pub fn start(app: &Arc<App>) {
    scan_tool_usage(app, SCAN_FIRST);
}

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

#[cfg(test)]
mod scan_timer_tests {
    use super::*;
    use crate::wire::switch_on_tests::{ask, built};

    #[tokio::test(flavor = "multi_thread")]
    async fn the_armed_scan_fills_what_the_tool_sources_route_reads() {
        let (at, app) = built("toolscan").await;
        let home = paths(&app).claude_home;
        assert!(home.starts_with(std::env::temp_dir()), "a scratch home, never the person's own: {home:?}");
        std::fs::create_dir_all(home.join("projects/-repo")).unwrap();
        std::fs::write(home.join("projects/-repo/s1.jsonl"), "{}\n").unwrap();
        let read = || async { ask(&app, "GET", "/api/tool-sources", serde_json::Value::Null, false).await.1 };
        assert_eq!(read().await["sessionsTotal"], 0, "a request scans nothing");
        scan_tool_usage(&app, Duration::ZERO);
        let mut body = read().await;
        for _ in 0..200 {
            if body["sessionsTotal"] == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
            body = read().await;
        }
        assert_eq!((&body["sessionsTotal"], &body["scanPending"]), (&serde_json::json!(1), &serde_json::json!(0)), "{body}");
        drop(at);
    }
}
