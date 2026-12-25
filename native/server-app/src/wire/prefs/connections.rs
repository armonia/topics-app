//! `server/routes/connections.ts` and its renewal round.
//!
//! The routes keep Bun's guards: the access gate for all of them, and the person
//! for adding, renewing, removing and answering. Stricter than Bun, which takes
//! the mark of the interface while no key is registered.

use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Extension, Request};
use axum::response::Response;
use axum::routing::{delete, get, post};
use axum::Router;
use serde_json::{json, Value};
use topics_server_attention::api::{OutgoingPushPayload, PushService};
use topics_server_core::{js, Ctx};
use topics_server_prefs::connections::{self as registry, Answered, Edge, Spawn};
use topics_server_prefs::ids;
use topics_server_prefs::js::decode_uri_component;

use super::http;
use crate::App;

pub fn router() -> Router<Ctx> {
    Router::new()
        .route("/api/connection-requests", get(requests).fallback(http::unmatched))
        .route("/api/connection-requests/{id}/approve", post(answer).fallback(http::unmatched))
        .route("/api/connection-requests/{id}/refuse", post(answer).fallback(http::unmatched))
        .route("/api/connections", get(list).post(add).fallback(http::unmatched))
        .route("/api/connections/{id}", delete(remove).fallback(http::unmatched))
        .route("/api/connections/{id}/renew", post(renew).fallback(http::unmatched))
}

async fn requests(ctx: Ctx) -> Response {
    http::ok(registry::pending_requests(&ctx.data_dir))
}

async fn list(ctx: Ctx) -> Response {
    http::ok(registry::list(&ctx.data_dir))
}

async fn add(ctx: Ctx, Extension(app): Extension<Arc<App>>, request: Request) -> Response {
    let (parts, bytes) = match http::read(request, http::BODY_CAP).await {
        Ok(read) => read,
        Err(response) => return response,
    };
    if let Err(response) = http::require_person(&app, &ctx, &parts, &bytes, "adding a connection") {
        return response;
    }
    let Some(id) = ids::uuid() else { return http::failed("connections", "no random bytes") };
    let Some(row) = registry::new_row(&http::parse(&bytes).unwrap_or(Value::Null), &id) else {
        return http::json(400, json!({ "ok": false, "error": "expected name, checkCommand and renewCommand" }));
    };
    let answer = registry::public(&row);
    match registry::add(&ctx.data_dir, row) {
        Ok(()) => http::json(201, json!({ "connection": answer })),
        Err(why) => http::failed("connections", why),
    }
}

fn not_found() -> Response {
    http::json(404, json!({ "ok": false, "error": "not found" }))
}

/// The id is compared as it is written in the path, not decoded.
fn id_in(path: &str, from_end: usize) -> String {
    path.rsplit('/').nth(from_end).unwrap_or("").to_string()
}

async fn renew(ctx: Ctx, Extension(app): Extension<Arc<App>>, request: Request) -> Response {
    let (parts, bytes) = match http::read(request, http::BODY_CAP).await {
        Ok(read) => read,
        Err(response) => return response,
    };
    if let Err(response) = http::require_person(&app, &ctx, &parts, &bytes, "renewing a connection") {
        return response;
    }
    let id = id_in(parts.uri.path(), 1);
    match registry::renew(&ctx.data_dir, &id, &Spawn, js::now_ms()).await {
        Ok(Some(row)) => http::ok(json!({ "connection": registry::public(&row) })),
        Ok(None) => not_found(),
        Err(why) => http::failed("connections", why),
    }
}

async fn remove(ctx: Ctx, Extension(app): Extension<Arc<App>>, request: Request) -> Response {
    let (parts, bytes) = match http::read(request, http::BODY_CAP).await {
        Ok(read) => read,
        Err(response) => return response,
    };
    if let Err(response) = http::require_person(&app, &ctx, &parts, &bytes, "removing a connection") {
        return response;
    }
    match registry::remove(&ctx.data_dir, &id_in(parts.uri.path(), 0)) {
        Ok(true) => http::ok(json!({ "ok": true })),
        Ok(false) => not_found(),
        Err(why) => http::failed("connections", why),
    }
}

async fn answer(ctx: Ctx, Extension(app): Extension<Arc<App>>, request: Request) -> Response {
    let (parts, bytes) = match http::read(request, http::BODY_CAP).await {
        Ok(read) => read,
        Err(response) => return response,
    };
    let path = parts.uri.path().to_string();
    let approve = id_in(&path, 0) == "approve";
    // The agent that depends on the access must not answer for the person.
    if let Err(response) = http::require_person(&app, &ctx, &parts, &bytes, "answering a connection request") {
        return response;
    }
    let Some(id) = decode_uri_component(&id_in(&path, 1)) else { return http::failed("connections", "URI malformed") };
    match registry::answer_request(&ctx.data_dir, &id, approve, &Spawn, js::now_ms()).await {
        // The whole row, argv included, as Bun answers here (a defect of Bun's).
        Ok(Answered::Done { request, connection }) => http::ok(json!({ "ok": true, "request": request, "connection": connection })),
        Ok(Answered::Refused(status, error)) => http::json(status, json!({ "ok": false, "error": error })),
        Err(why) => http::failed("connections", why),
    }
}

async fn run_round(app: &Arc<App>) -> std::io::Result<()> {
    let data = app.ctx.data_dir.clone();
    for edge in registry::round(&data, &Spawn, js::now_ms).await? {
        match edge {
            Edge::Recovered(row) => {
                eprintln!("[connections] {}: recovered", row.get("name").and_then(Value::as_str).unwrap_or(""));
                registry::resolve_by_recovery(&data, row.get("id").and_then(Value::as_str).unwrap_or(""), js::now_ms())?;
            }
            Edge::NeedsPerson(row) => {
                eprintln!("[connections] {}: needs the person", row.get("name").and_then(Value::as_str).unwrap_or(""));
                let Some(id) = ids::uuid() else { continue };
                if let Some(push) = registry::open_request(&data, &row, &id, js::now_ms())? {
                    let sender = app.services.get::<PushService>();
                    let payload = OutgoingPushPayload { title: push.title, body: push.body, tag: Some(push.tag), url: Some(push.url), ..Default::default() };
                    if let Err(why) = sender.send_notice(topics_server_attention::notices::types::NoticeType::Decide, payload, None).await {
                        eprintln!("[connection-requests] push failed: {why}");
                    }
                }
            }
        }
    }
    Ok(())
}

/// The first round shortly after boot, then every quarter of an hour; one task,
/// so two never overlap. Held still in quiet mode and under `NODE_ENV=test`.
pub fn start(app: &Arc<App>) {
    let held = std::env::var("TOPICS_QUIET").is_ok_and(|v| v == "1") || std::env::var("NODE_ENV").is_ok_and(|v| v == "test");
    if held {
        return;
    }
    let app = app.clone();
    tokio::spawn(async move {
        let began = tokio::time::Instant::now();
        tokio::time::sleep(Duration::from_millis(registry::FIRST_ROUND_MS)).await;
        let period = Duration::from_millis(registry::ROUND_MS);
        let mut every = tokio::time::interval_at(began + period, period);
        every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            if let Err(why) = run_round(&app).await {
                eprintln!("[connections] the round failed: {why}");
            }
            every.tick().await;
        }
    });
}
