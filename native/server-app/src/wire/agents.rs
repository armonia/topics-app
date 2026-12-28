//! `native/server-agents` in the server without Bun: the agents, their channel
//! engine's files and database, a skill's body and the empty voice note.
//!
//! NOT REGISTERED here, although `server-agents` answers them too:
//! `/api/providers/endpoints` (the providers' wiring), `/api/agent-permissions`
//! and `/stopped` (whoever owns the permissions), `/api/mcp/gateway/settings`
//! (`wire/mcp.rs`).

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Query, Request as Asked};
use axum::http::{header, HeaderName};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};
use topics_server_agents::links::{any_linked, for_request};
use topics_server_agents::live::{ChannelLive, INTERVAL};
use topics_server_agents::{edit, stale, Env, Request, Routes};
use topics_server_core::{Ctx, Reply, Role};
use topics_server_hub::local::LocalHub;
use topics_server_metering::schedule::jobs::{owned_by_topics, owned_by_topics_message};
use topics_server_shared::api::process_env;
use topics_server_shared::server::quiet_mode::quiet_skip;

use crate::App;

/// The largest body Bun takes, its default.
const MAX_BODY: usize = 128 * 1024 * 1024;

pub fn install(app: &Arc<App>) {
    app.services.put(Arc::new(Routes::new(Env::from_process(app.root.clone()))));
}

/// [`Routes::answer`] for a request of the server.
async fn answer(routes: Arc<Routes>, ctx: Ctx, req: Asked) -> Response {
    let (parts, body) = req.into_parts();
    let Ok(body) = axum::body::to_bytes(body, MAX_BODY).await else { return Reply::error(413, "Payload Too Large") };
    let links = match for_request(&ctx, parts.uri.path()).await {
        Ok(links) => links,
        Err(error) => {
            eprintln!("[agent-channels] {error}");
            return Reply::error(500, "Internal Server Error");
        }
    };
    let guest = ctx.caller.role == Some(Role::Guest);
    // Files, SQLite and a subprocess: off the threads that move bytes.
    let answered = tokio::task::spawn_blocking(move || {
        let said = |name: HeaderName| parts.headers.get(name).and_then(|v| v.to_str().ok());
        routes.answer(&Request {
            method: parts.method.as_str(),
            path: parts.uri.path(),
            query: parts.uri.query(),
            authorization: said(header::AUTHORIZATION),
            daemon_token: said(HeaderName::from_static("x-daemon-token")),
            guest,
            user_agent: said(header::USER_AGENT),
            body: &body,
            links: &links,
        })
    })
    .await;
    match answered {
        Ok(Some(reply)) => reply,
        // Where Bun throws.
        _ => Reply::error(500, "Internal Server Error"),
    }
}

/// `ctx.json({ error }, status)`, which these routes use: never stored.
fn refusal(status: u16, message: &str) -> Response {
    Reply::json_status(status, json!({ "error": message }))
}

/// `POST /api/agent-config/<kind>`.
async fn config_edit(env: Arc<Env>, ctx: Ctx, kind: &'static str, body: Bytes) -> Response {
    let text = String::from_utf8_lossy(&body);
    let Ok(body) = serde_json::from_str::<Value>(text.strip_prefix('\u{feff}').unwrap_or(&text)) else {
        return refusal(400, "invalid JSON body");
    };
    // The edit would switch a job on again in the old scheduler while Topics already runs it.
    if let Some(id) = body.get("id").and_then(Value::as_str).filter(|_| kind == "job") {
        let asked = id.to_string();
        match ctx.db.read(move |db| Ok(owned_by_topics(db, &asked).map_err(|e| e.to_string()))).await {
            Ok(Ok(false)) => {}
            Ok(Ok(true)) => return refusal(409, &owned_by_topics_message(id)),
            Ok(Err(e)) => return Reply::error(500, &e),
            Err(e) => return Reply::error(500, &e.to_string()),
        }
    }
    let done = tokio::task::spawn_blocking(move || {
        let applied = edit::apply(&env, kind, &body)?;
        let service = if applied.restart { edit::reload(&env) } else { "live" };
        Ok::<_, String>(json!({ "ok": true, "file": applied.file, "backup": applied.backup, "service": service }))
    })
    .await;
    match done {
        Ok(Ok(value)) => Reply::json(value),
        Ok(Err(message)) => refusal(400, &message),
        Err(e) => Reply::error(500, &e.to_string()),
    }
}

fn bot_token() -> Option<String> {
    std::env::var("DISCORD_BOT_TOKEN").ok().filter(|t| !t.is_empty())
}

/// `GET /api/agent-channels/stale-threads`: without a token and a guild it touches nothing.
async fn stale_threads(Query(query): Query<Vec<(String, String)>>) -> Response {
    let param = |name: &str| query.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str());
    let token = bot_token();
    let (Some(token), Some(guild)) = (token, param("guild").filter(|g| !g.is_empty())) else {
        return refusal(400, "DISCORD_BOT_TOKEN and ?guild= are required");
    };
    let max = param("maxAgeHours").map_or(24.0, topics_server_agents::js::parse_number);
    let max = if max.is_finite() { max } else { 24.0 };
    match stale::query(stale::API, &token, guild, topics_server_agents::js::now_ms(), max).await {
        Ok(found) => Reply::json(json!({ "stale": found })),
        Err(e) => refusal(502, &format!("discord query failed: {e}")),
    }
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let routes = app.services.get::<Routes>();
    let env = Arc::new(Env::from_process(app.root.clone()));
    let read = || {
        let routes = routes.clone();
        move |ctx: Ctx, req: Asked| answer(routes, ctx, req)
    };
    let edits = |kind: &'static str| {
        let env = env.clone();
        move |ctx: Ctx, body: Bytes| config_edit(env, ctx, kind, body)
    };
    Router::new()
        .route("/api/stt/vuota", post(read())) // allow-italian: wire path
        .route("/api/skills/load", post(read()))
        .route("/api/agent-channels", get(read()))
        .route("/api/agent-channels/card/{id}", get(read()))
        .route("/api/agent-channels/column", get(read()))
        .route("/api/agent-channels/conversation", get(read()))
        .route("/api/agent-channels/messages", get(read()))
        .route("/api/agent-channels/places", get(read()))
        .route("/api/agent-channels/activity", get(read()))
        .route("/api/agent-channels/stale-threads", get(stale_threads))
        .route("/api/agent-config", get(read()))
        .route("/api/agent-config/persona", get(read()).post(edits("persona")))
        .route("/api/agent-config/chat", post(edits("chat")))
        .route("/api/agent-config/job", post(edits("job")))
        .route("/api/agent-config/route", post(edits("route")))
        .route("/api/agents", get(read()).post(read()))
}

/// The `channels:changed` frames: one reader of the channel service's file, on
/// a timer, working only while a window is connected and a project has a channel.
pub fn start(app: &Arc<App>) {
    if quiet_skip("channel feed", &process_env()) {
        return;
    }
    let app = Arc::downgrade(app);
    tokio::spawn(async move {
        let mut live = ChannelLive::default();
        let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + INTERVAL, INTERVAL);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tick.tick().await;
            let Some(app) = app.upgrade() else { return };
            let watched = app.services.find::<LocalHub>().is_some_and(|hub| hub.client_count() > 0);
            if !watched || !app.ctx.db.read(any_linked).await.unwrap_or(false) {
                continue;
            }
            let routes = app.services.get::<Routes>();
            let beat = tokio::task::spawn_blocking(move || {
                let frame = live.beat(&routes);
                (live, frame)
            });
            let frame;
            (live, frame) = beat.await.unwrap_or_else(|error| {
                eprintln!("[channel-live] a beat stopped: {error}");
                (ChannelLive::default(), None)
            });
            if let Some(frame) = frame {
                app.ctx.events.publish(frame);
            }
        }
    });
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[tokio::test]
    async fn stale_threads_need_the_bot_token_of_the_variable() {
        std::env::remove_var("DISCORD_BOT_TOKEN");
        assert_eq!(bot_token(), None);
        let refused = stale_threads(Query(vec![("guild".into(), "g".into())])).await;
        assert_eq!(refused.status(), 400);
        std::env::set_var("DISCORD_BOT_TOKEN", "t0");
        assert_eq!(bot_token().as_deref(), Some("t0"));
        std::env::remove_var("DISCORD_BOT_TOKEN");
    }
}
