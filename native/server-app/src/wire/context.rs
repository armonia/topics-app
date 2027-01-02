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

/// How often the transcripts are looked at for the tools they used.
const USAGE_EVERY: Duration = Duration::from_secs(60);
/// The boot has better things to read first.
const USAGE_AFTER: Duration = Duration::from_secs(5);

/// The count behind the page of the tool sources: a few files a round, so the
/// first full count takes some minutes.
pub fn start(app: &Arc<App>) {
    count_tools(app, USAGE_AFTER, USAGE_EVERY);
}

fn count_tools(app: &Arc<App>, first: Duration, every: Duration) {
    let app = Arc::downgrade(app);
    let counting = std::thread::Builder::new().name("tool-usage".into()).spawn(move || {
        std::thread::sleep(first);
        while let Some(app) = app.upgrade() {
            app.services.get::<State>().scan_tool_usage(&paths(&app));
            drop(app);
            std::thread::sleep(every);
        }
    });
    if let Err(error) = counting {
        eprintln!("[tool-usage] no thread, the tool sources stay uncounted: {error}");
    }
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
mod tests {
    use axum::http::Request as Call;
    use serde_json::Value;
    use tower::ServiceExt;

    use super::*;

    /// The page of the tool sources, from its own address: the sessions that used
    /// a tool are counted by the timer, not by a request.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_tool_sources_say_how_many_sessions_used_them() {
        let app = crate::wire::nodes::test_app("tool-usage");
        let claude = paths(&app).claude_home;
        std::fs::create_dir_all(claude.join("projects/one")).unwrap();
        std::fs::write(claude.join("settings.json"), r#"{"permissions":{"deny":["WebFetch"]}}"#).unwrap();
        let line = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"WebFetch","input":{}}]}}"#;
        std::fs::write(claude.join("projects/one/s1.jsonl"), format!("{line}\n")).unwrap();
        start(&app);
        let routes = app.router().with_state(app.ctx.clone());
        let mut last = Value::Null;
        for _ in 0..80 {
            let mut call = Call::get("/api/tool-sources").header("host", "localhost").body(Body::empty()).unwrap();
            call.extensions_mut().insert(topics_server_core::Caller {
                role: Some(Role::Owner),
                address: std::net::Ipv4Addr::LOCALHOST.into(),
                via_tunnel: false,
                ..topics_server_core::Caller::unknown()
            });
            let answer = routes.clone().oneshot(call).await.unwrap();
            let bytes = axum::body::to_bytes(answer.into_body(), 1 << 20).await.unwrap();
            last = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            let used = last["sources"].as_array().into_iter().flatten().find(|s| s["id"] == "builtin:WebFetch").map(|s| s["sessions"].clone());
            if used == Some(1.into()) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("nobody counted the transcript: {last}");
    }

    /// The Topics row of the startup weight: the envelope of the last turn, with
    /// the contradictions of the channel engine's rules on the layer they name.
    /// @covers CTX-START-04
    #[tokio::test(flavor = "multi_thread")]
    async fn the_topics_row_measures_the_last_turn_and_shows_the_rule_conflicts() {
        let app = crate::wire::nodes::test_app("topics-startup");
        let engine = paths(&app).engine_home;
        assert!(engine.starts_with(&app.ctx.home), "never write into a real engine home: {engine:?}");
        std::fs::create_dir_all(&engine).unwrap();
        std::fs::write(engine.join("engine.json"), r#"{"agents":{"one":{"workspace":"/w/one","account":"one"},"two":{"workspace":"/w/two"}}}"#).unwrap();
        std::fs::write(engine.join("config.json"), r#"{"channels":{"discord":{"ghost":{}}}}"#).unwrap();
        let envelope = serde_json::from_value(serde_json::json!({
            "topicId": "t1", "sessionKey": "topic:t1", "providerName": "claude-code", "providerStrategy": "history-aware",
            "systemBlocks": [{ "id": "rules", "label": "engine.json", "category": "file", "content": "be brief", "tokens": 2,
                "enabled": true, "countInBudget": true, "sourceUri": "/w/engine.json", "editable": false, "injectedByTopicsApp": true }],
            "history": [], "userMessage": { "content": "hello" },
            "diagnostics": { "totalTokens": 40, "budgetLimit": 100, "budgetPercent": 40, "droppedHistoryTurns": 0,
                "historyEntries": [], "warnings": [], "assembledAt": 1 },
        }))
        .unwrap();
        app.services.get::<topics_server_prompt::service::PromptService>().snapshots.push(envelope);

        let mut call = Call::get("/api/harness-startup?harness=topics").header("host", "localhost").body(Body::empty()).unwrap();
        call.extensions_mut().insert(topics_server_core::Caller {
            role: Some(Role::Owner),
            address: std::net::Ipv4Addr::LOCALHOST.into(),
            via_tunnel: false,
            ..topics_server_core::Caller::unknown()
        });
        let answer = app.router().with_state(app.ctx.clone()).oneshot(call).await.unwrap();
        let bytes = axum::body::to_bytes(answer.into_body(), 1 << 20).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();

        assert!(body["missing"].is_null(), "a turn was sent, nothing is missing: {body}");
        assert_eq!(body["latest"]["session"], "t1", "{body}");
        let layers = body["latest"]["layers"].as_array().unwrap();
        let rules = layers.iter().find(|l| l["id"] == "native:rules").unwrap();
        assert!(rules["conflicts"][0].as_str().is_some_and(|c| c.contains("ghost")), "{body}");
    }
}
