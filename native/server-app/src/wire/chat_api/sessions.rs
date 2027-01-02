//! Routes of the chats as sessions: history and find, fork, edit, move,
//! coordinator, session control and commands, answered by
//! `topics_server_chat_api::sessions`.

mod child_weight;
mod ports;
pub(super) use ports::register_chat_project;

use std::sync::Arc;

use axum::extract::Request as AxumRequest;
use axum::http::{header, HeaderValue, Method, StatusCode, Uri};
use axum::response::Response;
use axum::routing::{any, get, post};
use axum::Router;
use serde_json::Value;
use topics_server_chat_api::sessions::{chat_move, commands, edit, fork, history, history_prompts, orchestrator, peers, read_json, session_control};
use topics_server_core::{Ctx, Reply};

use super::topics::host::Host;
use super::topics::url_pairs;
use crate::App;

pub(super) fn install(app: &Arc<App>) {
    app.services.put(Arc::new(child_weight::ChildWeights::default()));
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let app = app.clone();
    let serve = move |ctx: Ctx, req: AxumRequest| {
        let app = app.clone();
        async move { answer(app, ctx, req).await }
    };
    let mut router = topics_server_chat_api::api::sessions_router();
    for path in ["/api/history/{sessionKey}"] {
        router = router.route(path, get(serve.clone()).post(serve.clone()));
    }
    // `/api/processes` is in `fleet/processes`, `move-grant` in `approvals.rs`.
    for path in ["/api/live-work", "/api/topics/{id}/live-work", "/api/topics/{id}/project-id", "/api/messages/{messageId}/tool/{toolCallId}/detail"] {
        router = router.route(path, get(serve.clone()));
    }
    for path in [
        "/api/history-find",
        "/api/history-prompts",
        "/api/sessions/{sessionKey}/switch-topic",
        "/api/sessions/{sessionKey}/new-topic",
        "/api/sessions/{sessionKey}/create-project",
        "/api/sessions/{sessionKey}/open-project",
        "/api/command",
        "/api/topics/{id}/move",
        "/api/sessions/{sessionKey}/move-chat",
        "/api/topics/{id}/fork",
        "/api/messages/{messageId}/edit",
        "/api/messages/{messageId}/regenerate",
    ] {
        router = router.route(path, post(serve.clone()));
    }
    for path in ["/api/session-peers", "/api/session-peers/received"] {
        router = router.route(path, get(session_peers));
    }
    router.route("/api/topics/{id}/side-question", any(serve.clone())).route("/api/orchestrator-sessions/global/ensure", any(serve.clone()))
}

pub(super) fn start(_app: &Arc<App>) {}

/// The other end of a message between sessions, and the rows it became there.
async fn session_peers(ctx: Ctx, uri: Uri) -> Response {
    let query = uri.query().map(url_pairs).unwrap_or_default();
    let param = |name: &str| query.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone()).unwrap_or_default();
    let found = if uri.path().ends_with("/received") {
        let (from, to, text) = (param("from"), param("to"), param("text"));
        if from.is_empty() || to.is_empty() {
            // `ctx.json` on Bun, so never stored: `Reply::error` carries no such header.
            return Reply::json_status(400, serde_json::json!({ "error": "from and to required" }));
        }
        ctx.db.read(move |db| peers::received_rows(db, &from, &to, &text)).await
    } else {
        let (topics, agents) = (param("topics"), param("agents"));
        ctx.db.read(move |db| peers::session_peers(db, &topics, &agents)).await
    };
    match found {
        Ok(body) => Reply::json_status(200, body),
        Err(error) => {
            eprintln!("[session-peers] {error}");
            Reply::error(500, "Internal Server Error")
        }
    }
}

fn not_found() -> Response {
    let mut response = Response::new(axum::body::Body::from("Not Found"));
    *response.status_mut() = StatusCode::NOT_FOUND;
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain;charset=utf-8"));
    response
}

async fn answer(app: Arc<App>, ctx: Ctx, req: AxumRequest) -> Response {
    let (head, body) = req.into_parts();
    let Ok(body) = axum::body::to_bytes(body, 16 * 1024 * 1024).await else { return Reply::error(413, "body too large") };
    let done = tokio::task::spawn_blocking(move || {
        let host = Host::new(&app, ctx);
        let (method, path) = (head.method.as_str(), head.uri.path());
        let target = head.uri.path_and_query().map_or(path, |p| p.as_str());
        let ports = ports::Ports { host: &host, method, target, body: &body, headers: &head.headers, reply: Default::default(), provider: Default::default() };
        let answered = if let Some(answer) = edit::edit(&ports, method, path, &head.headers, &body) {
            Some(answer.into_response())
        } else {
            let query = head.uri.query().map(url_pairs).unwrap_or_default();
            let json = if head.method == Method::GET { Value::Null } else { read_json(&body) };
            let history = || {
                history::history(&ports, method, path, &query, &json)
                    .or_else(|| history::tool_detail(&ports, &host.open_reader()?, method, path))
            };
            history()
                .or_else(|| history::history_find(&ports, method, path, &json))
                .or_else(|| history_prompts::history_prompts(&ports, &host.open_reader()?, method, path, &json))
                .or_else(|| orchestrator::ensure(&ports, method, path, &head.headers))
                .or_else(|| session_control::session_control(&ports, method, path, &body))
                .or_else(|| commands::commands(&ports, method, path, &query, &body))
                .or_else(|| chat_move::chat_move(&ports, method, path, &head.headers, &body))
                .or_else(|| fork::fork(&ports, method, path, &body))
                .map(|answer| {
                    // Bun refuses this one with `errorResponse`, which sets no `Cache-Control`.
                    if answer.status == 400 && path.ends_with("/move-grant") {
                        Reply::error(400, answer.body["error"].as_str().unwrap_or_default())
                    } else {
                        answer.into_response()
                    }
                })
        };
        match host.failure() {
            Some((status, why)) => Reply::error(status, &why),
            None => answered.unwrap_or_else(not_found),
        }
    })
    .await;
    done.unwrap_or_else(|error| Reply::error(500, &error.to_string()))
}
