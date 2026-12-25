//! `server/routes/app-settings.ts`: the read, the validated write with its
//! effects on the running services, the profile token, the session defaults.

mod rules;

use std::sync::Arc;

use axum::extract::{Extension, Request};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Map, Value};
use topics_server_core::{js, Ctx, DbError};
use topics_server_providers::registry::registry::Registry;
use topics_server_providers::registry::snapshot::SnapshotManager;
use topics_server_prefs::{calendar, ids, settings};

use super::http;
use crate::wire::system_around::DiscordPresence;
use crate::App;

pub fn router() -> Router<Ctx> {
    Router::new()
        .route("/api/app-settings", get(read).put(write).fallback(http::unmatched))
        .route("/api/app-settings/profile-token", post(publish_token).delete(revoke_token).fallback(http::unmatched))
        .route("/api/session-defaults", get(session_defaults).fallback(http::unmatched))
}

async fn row(ctx: &Ctx) -> Result<Map<String, Value>, DbError> {
    ctx.db.read(settings::read).await
}

async fn read(ctx: Ctx) -> Response {
    // A failed read is never a row of nulls: null means "never touched".
    match row(&ctx).await {
        Ok(found) => http::ok(json!({ "settings": found })),
        Err(why) => {
            eprintln!("[app-settings] the settings row could not be read: {why}");
            http::json(503, json!({ "ok": false, "error": "settings unreadable" }))
        }
    }
}

async fn session_defaults(ctx: Ctx) -> Response {
    match ctx.db.read(settings::session_defaults).await {
        Ok(view) => http::ok(view),
        Err(why) => http::db_failed(why),
    }
}

async fn store(ctx: &Ctx, patch: Map<String, Value>) -> Result<(), DbError> {
    let now = js::iso_time(js::now_ms());
    ctx.db.write(move |db| settings::update(db, &patch, &now)).await
}

fn one(key: &str, value: Value) -> Map<String, Value> {
    Map::from_iter([(key.to_string(), value)])
}

/// Idempotent: a token already there is answered as it is.
async fn publish_token(ctx: Ctx) -> Response {
    // Bun reads the row as all null when the read fails.
    let current = row(&ctx).await.ok().and_then(|r| r.get("profileShareToken").and_then(Value::as_str).map(str::to_string)).filter(|t| !t.is_empty());
    let token = match current {
        Some(token) => token,
        None => {
            let Some(token) = ids::token() else { return http::failed("profile token", "no random bytes") };
            if let Err(why) = store(&ctx, one("profileShareToken", token.as_str().into())).await {
                return http::db_failed(why);
            }
            token
        }
    };
    http::ok(json!({ "ok": true, "token": token }))
}

async fn revoke_token(ctx: Ctx) -> Response {
    match store(&ctx, one("profileShareToken", Value::Null)).await {
        Ok(()) => http::ok(json!({ "ok": true })),
        Err(why) => http::db_failed(why),
    }
}

async fn write(ctx: Ctx, Extension(app): Extension<Arc<App>>, request: Request) -> Response {
    let (parts, bytes) = match http::read(request, http::BODY_CAP).await {
        Ok(read) => read,
        Err(response) => return response,
    };
    let Some(body) = http::parse(&bytes) else { return http::json(400, json!({ "ok": false, "error": "Invalid JSON body" })) };
    // An array is an object in JavaScript, with none of these keys.
    let body = match body {
        Value::Object(body) => body,
        Value::Array(_) => Map::new(),
        _ => return http::json(400, json!({ "ok": false, "error": "Body must be an object" })),
    };
    let current = row(&ctx).await.unwrap_or_default();
    let projects = ctx
        .db
        .read(|db| {
            let mut statement = db.prepare("SELECT path FROM projects WHERE archived = 0")?;
            let found = statement.query_map([], |r| r.get::<_, Option<String>>(0))?;
            Ok(found.filter_map(Result::ok).flatten().collect::<Vec<_>>())
        })
        .await
        .unwrap_or_default();
    let registry = app.services.find::<Registry>();
    let providers = registry.as_ref().map(|r| r.list().into_iter().map(|p| p.name).collect::<Vec<_>>());
    let machine = rules::Machine { home: ctx.home.clone(), current: current.clone(), projects, providers };
    let (patch, errors) = match tokio::task::spawn_blocking(move || rules::validate(&body, &machine)).await {
        Ok(Ok(validated)) => validated,
        Ok(Err(missing)) => return http::not_wired(missing),
        Err(why) => return http::failed("app-settings", why),
    };
    if !errors.is_empty() {
        return http::json(400, json!({ "ok": false, "errors": errors }));
    }
    // A write that loosens a guard on the agents is the person's.
    if rules::loosens_guard(&current, &patch, &ctx.home) {
        if let Err(response) = http::require_person(&app, &ctx, &parts, &bytes, "loosening an agent permission, approval mode, deletable folders, the worktree cleanup or the jobs agents may start") {
            return response;
        }
    }
    if rules::removes_delivery(&current, &patch) {
        if let Err(response) = http::require_person(&app, &ctx, &parts, &bytes, "removing the delivery settings") {
            return response;
        }
    }
    if let Err(why) = store(&ctx, patch.clone()).await {
        return http::db_failed(why);
    }
    let changed = |keys: &[&str]| keys.iter().any(|k| patch.contains_key(*k));
    // The same model goes into every composer's snapshot now.
    let mut stale: Vec<&str> = Vec::new();
    if changed(&["openaiModel", "openaiMaxTokens"]) {
        stale.push("openai");
    }
    if changed(&["claudeModel", "claudeMaxTokens"]) {
        stale.push("claude");
    }
    if changed(&["claudeModel"]) {
        stale.extend(["claude-code", "topics"]);
    }
    match app.services.find::<SnapshotManager>() {
        Some(snapshots) => stale.iter().for_each(|name| snapshots.invalidate(name)),
        None if !stale.is_empty() => eprintln!("[solo] not wired: server-providers::SnapshotManager::invalidate"),
        None => {}
    }
    if changed(&["discordPresenceEnabled", "discordDetailLevel"]) {
        if let Some(presence) = app.services.find::<DiscordPresence>() {
            tokio::task::spawn_blocking(move || (presence.reconcile)());
        }
    }
    // A calendar that changed address, window or switch must not answer out of the old one.
    if changed(&["calendarFeedUrl", "calendarEnabled", "calendarHorizonDays"]) {
        calendar::reset_cache();
    }
    if registry.as_ref().is_some_and(|r| r.recompute_default()) {
        ctx.events.publish(json!({ "type": "gateway:status", "connected": true }));
    }
    match row(&ctx).await {
        Ok(found) => http::ok(json!({ "ok": true, "settings": found, "default": registry.and_then(|r| r.default_name()) })),
        Err(why) => {
            eprintln!("[app-settings] saved, but the settings row could not be read back: {why}");
            http::json(503, json!({ "ok": false, "error": "settings saved but unreadable" }))
        }
    }
}
