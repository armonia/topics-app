//! `server/routes/push.ts` and `notifications.ts`, and the sender of the web
//! pushes of the process (`server/push-service.ts`), in the registry as
//! [`PushService`].

use std::path::PathBuf;
use std::sync::Arc;

use axum::extract::{Extension, Request};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};
use topics_server_attention::api::{parse_notification_input, HttpTransport, OutgoingPushPayload, PushService};
use topics_server_attention::notices::preferences::notice_person_of;
use topics_server_attention::notices::types::NoticeType;
use topics_server_attention::notify::delivery::PushTransport;
use topics_server_attention::notify::devices::{deliverable_subscriptions, DeliverableSubscription};
use topics_server_attention::ports::PushPorts;
use topics_server_core::rusqlite::Connection;
use topics_server_core::{dirs, js, Ctx, Role};
use topics_server_prefs::js::{parse_int, query_param, trim};
use topics_server_prefs::{db, ids, notifications, push};

use super::http;
use crate::App;

struct Ports {
    ctx: Ctx,
    root: PathBuf,
}

impl PushPorts for Ports {
    fn quiet_skip(&self, what: &str) -> bool {
        let on = std::env::var("TOPICS_QUIET").is_ok_and(|v| ["1", "true", "yes"].contains(&v.trim().to_lowercase().as_str()));
        let kept = std::env::var("TOPICS_QUIET_KEEP").is_ok_and(|list| list.split(',').any(|f| !f.trim().is_empty() && what.to_lowercase().contains(&f.trim().to_lowercase())));
        if on && !kept {
            eprintln!("[quiet] {what}: off (TOPICS_QUIET=1)");
        }
        on && !kept
    }

    fn vapid_keys_path(&self) -> PathBuf {
        dirs::state_dir(&self.root).join(".state").join("vapid-keys.json")
    }

    /// Where releases before the state folder kept the keys.
    fn legacy_vapid_keys_path(&self) -> Option<PathBuf> {
        let folder = ["TOPICS_DATA_DIR", "DATA_DIR", "TOPICS_STATE_ROOT"]
            .iter()
            .find_map(|name| std::env::var_os(name).filter(|v| !v.is_empty()))
            .map(PathBuf::from)
            .unwrap_or_else(|| self.root.join("server"));
        Some(folder.join("vapid-keys.json"))
    }

    fn vapid_subject(&self) -> Option<String> {
        vapid_subject_variable()
    }

    fn deliverable_subscriptions(&self) -> Result<Vec<DeliverableSubscription>, String> {
        self.ctx.db.read_blocking(deliverable_subscriptions).map_err(|e| e.to_string())
    }

    fn with_db(&self, work: &mut dyn FnMut(&Connection)) -> bool {
        self.ctx.db.read_blocking(|db| {
            work(db);
            Ok(())
        })
        .is_ok()
    }

    /// The push service says the subscription is gone.
    fn remove_subscription(&self, endpoint: &str) {
        let (db, endpoint) = (self.ctx.db.clone(), rusqlite_text(endpoint));
        tokio::spawn(async move {
            if let Err(why) = db.write(move |db| push::unsubscribe(db, &endpoint)).await {
                eprintln!("[Push] an expired subscription was not removed: {why}");
            }
        });
    }

    fn transport(&self) -> Arc<dyn PushTransport> {
        Arc::new(HttpTransport)
    }
}

fn rusqlite_text(text: &str) -> topics_server_core::rusqlite::types::Value {
    topics_server_core::rusqlite::types::Value::Text(text.to_string())
}

pub fn install(app: &Arc<App>) {
    let ports = Ports { ctx: app.ctx.clone(), root: app.root.clone() };
    app.services.put(Arc::new(PushService::new(Arc::new(ports))));
}

/// The keys are made at boot, so that a broken file is said then.
pub fn start(app: &Arc<App>) {
    let sender = app.services.get::<PushService>();
    tokio::task::spawn_blocking(move || {
        if let Err(why) = sender.init_vapid() {
            eprintln!("[Push] VAPID: {why}");
        }
    });
}

pub fn router() -> Router<Ctx> {
    Router::new()
        .route("/api/push/vapid-public-key", get(public_key).fallback(http::unmatched))
        .route("/api/push/devices", get(devices).fallback(http::unmatched))
        .route("/api/push/subscribe", post(subscribe).fallback(http::unmatched))
        .route("/api/push/devices/prefs", post(prefs).fallback(http::unmatched))
        .route("/api/push/unsubscribe", post(unsubscribe).fallback(http::unmatched))
        .route("/api/notifications", get(list).post(record).fallback(http::unmatched))
        .merge(super::notices::router())
}

async fn public_key(Extension(app): Extension<Arc<App>>) -> Response {
    match app.services.get::<PushService>().public_key() {
        Ok(key) => http::ok(json!({ "publicKey": key })),
        Err(why) => http::failed("vapid", why),
    }
}

/// The person asking: their own devices and preferences, never another's.
pub(super) fn person_of(db: &Connection, ctx_device: Option<&str>, guest: bool) -> String {
    notice_person_of(db, ctx_device, guest)
}

fn guest(ctx: &Ctx) -> bool {
    ctx.caller.role == Some(Role::Guest)
}

async fn devices(ctx: Ctx, request: Request) -> Response {
    let this = query_param(request.uri().query(), "deviceId");
    if let (Some(auth), Some(this)) = (ctx.caller.device.clone(), this.clone().filter(|t| !t.is_empty())) {
        if let Err(why) = ctx.db.write(move |db| push::backfill(db, &auth, &this)).await {
            return http::db_failed(why);
        }
    }
    let (asking, guest) = (ctx.caller.device.clone(), guest(&ctx));
    let listed = ctx.db.read(move |db| {
        let me = person_of(db, asking.as_deref(), guest);
        push::devices(db, this.as_deref(), &|auth| person_of(db, auth, false) == me)
    });
    match listed.await {
        Ok(found) => http::ok(found),
        Err(why) => http::db_failed(why),
    }
}

/// `readJSON`: a body that is not JSON, or a falsy one, is "Invalid JSON".
async fn json_body(request: Request) -> Result<(axum::http::request::Parts, Value), Response> {
    let (parts, bytes) = http::read(request, http::BODY_CAP).await?;
    match http::parse(&bytes).filter(http::truthy) {
        Some(body) => Ok((parts, body)),
        None => Err(http::error(400, "Invalid JSON")),
    }
}

fn units(text: &str, max: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(max).collect();
    String::from_utf16_lossy(&units)
}

async fn subscribe(ctx: Ctx, request: Request) -> Response {
    let (parts, body) = match json_body(request).await {
        Ok(read) => read,
        Err(response) => return response,
    };
    let (endpoint, p256dh, auth) = (&body["endpoint"], &body["keys"]["p256dh"], &body["keys"]["auth"]);
    if ![endpoint, p256dh, auth].into_iter().all(http::truthy) {
        return http::error(400, "Invalid subscription");
    }
    let (Ok(endpoint), Ok(p256dh), Ok(auth)) = (db::bound(endpoint), db::bound(p256dh), db::bound(auth)) else {
        return http::failed("push subscribe", "a value with no binding");
    };
    let user_agent = http::header_text(&parts.headers, "user-agent").filter(|v| !v.is_empty()).map(str::to_string);
    let filled = |key: &str, max| body[key].as_str().map(trim).filter(|v| !v.is_empty()).map(|v| units(v, max));
    let subscription = push::Subscription {
        label: filled("label", 60).unwrap_or_else(|| push::label_from_user_agent(user_agent.as_deref().unwrap_or("")).to_string()),
        device_id: filled("deviceId", 64),
        auth_device: ctx.caller.device.clone(),
        endpoint,
        p256dh,
        auth,
        user_agent,
    };
    match ctx.db.write(move |db| push::subscribe(db, &subscription)).await {
        Ok(device) => http::ok(json!({ "ok": true, "device": device })),
        Err(why) => http::db_failed(why),
    }
}

async fn prefs(ctx: Ctx, request: Request) -> Response {
    let (_, body) = match json_body(request).await {
        Ok(read) => read,
        Err(response) => return response,
    };
    let device = body["deviceId"].as_str().map(str::to_string);
    let endpoint = body["endpoint"].as_str().map(str::to_string);
    if device.is_none() && endpoint.is_none() {
        return http::error(400, "deviceId or endpoint required");
    }
    let enabled = body["enabled"].as_bool();
    let when = match body.get("whenOpen") {
        None => None,
        Some(Value::String(v)) if v == "native" || v == "in-app" => Some(v.clone()),
        Some(_) => return http::error(400, "whenOpen must be 'native' or 'in-app'"),
    };
    if enabled.is_none() && when.is_none() {
        return http::error(400, "nothing to update");
    }
    let (asking, guest) = (ctx.caller.device.clone(), guest(&ctx));
    let written = ctx.db.write(move |db| {
        let me = person_of(db, asking.as_deref(), guest);
        push::set_prefs(db, device.as_deref(), endpoint.as_deref(), enabled, when.as_deref(), &|auth| person_of(db, auth, false) == me)
    });
    match written.await {
        Ok(Some(device)) => http::ok(json!({ "ok": true, "device": device })),
        Ok(None) => http::error(404, "device not found"),
        Err(why) => http::db_failed(why),
    }
}

async fn unsubscribe(ctx: Ctx, request: Request) -> Response {
    let (_, body) = match json_body(request).await {
        Ok(read) => read,
        Err(response) => return response,
    };
    if !http::truthy(&body["endpoint"]) {
        return http::error(400, "endpoint required");
    }
    let Ok(endpoint) = db::bound(&body["endpoint"]) else { return http::failed("push unsubscribe", "a value with no binding") };
    match ctx.db.write(move |db| push::unsubscribe(db, &endpoint)).await {
        Ok(()) => http::ok(json!({ "ok": true })),
        Err(why) => http::db_failed(why),
    }
}

async fn list(ctx: Ctx, request: Request) -> Response {
    let query = request.uri().query().map(str::to_string);
    // `parseInt(limit || "0") || undefined`: no limit asked is the page size.
    let limit = query_param(query.as_deref(), "limit").filter(|l| {
        let n = parse_int(l);
        !n.is_nan() && n != 0.0
    });
    let before = query_param(query.as_deref(), "before");
    // Bun answers an empty history when the log cannot be read.
    match ctx.db.read(move |db| notifications::list(db, limit.as_deref(), before.as_deref())).await {
        Ok(found) => http::ok(found),
        Err(why) => {
            eprintln!("[notification-log] list failed: {why}");
            http::ok(json!({ "rows": [], "unseen": 0, "unseenKeys": [] }))
        }
    }
}

async fn record(ctx: Ctx, Extension(app): Extension<Arc<App>>, request: Request) -> Response {
    let (_, bytes) = match http::read(request, http::BODY_CAP).await {
        Ok(read) => read,
        Err(response) => return response,
    };
    let body = http::parse(&bytes).unwrap_or(Value::Null);
    let Some(input) = parse_notification_input(&body) else { return http::error(400, "Invalid notification") };
    // A push reaches every device: only the owner may ask for one.
    let wants_push = body["push"] == Value::Bool(true);
    if wants_push && !ctx.caller.is_owner() {
        return http::json(403, json!({ "error": "owner required", "code": "owner_required" }));
    }
    let Some(id) = ids::uuid() else { return http::failed("notification", "no random bytes") };
    let row = notifications::Input {
        kind: input.kind.clone(),
        title: input.title.clone(),
        body: input.body.clone().unwrap_or_default(),
        target_kind: input.target_kind.clone(),
        target_id: input.target_id.clone(),
        dedupe_key: input.dedupe_key.clone(),
        group_key: input.group_key.clone(),
        source: input.source.clone().unwrap_or_else(|| "banner".into()),
        seen: input.seen == Some(true),
    };
    let written = ctx
        .db
        .write(move |db| {
            // An archived topic gets no row.
            if row.target_kind.as_deref() == Some("topic") {
                if let Some(topic) = &row.target_id {
                    let archived = db.query_row("SELECT COALESCE(archived, 0) FROM topics WHERE id = ?", [topic], |r| r.get::<_, i64>(0)).unwrap_or(0);
                    if archived != 0 {
                        return Ok(None);
                    }
                }
            }
            notifications::record(db, &row, &id, js::now_ms())
        })
        .await;
    let written = written.unwrap_or_else(|why| {
        eprintln!("[notification-log] insert failed: {why}");
        None
    });
    if let Some(row) = &written {
        ctx.events.publish(json!({ "type": "attention:history", "row": row }));
        if wants_push {
            let sender = app.services.get::<PushService>();
            let payload = OutgoingPushPayload { title: input.title, body: input.body.unwrap_or_default(), tag: Some(input.dedupe_key), url: Some("/".into()), ..Default::default() };
            tokio::spawn(async move {
                if let Err(why) = sender.send_notice(NoticeType::Broken, payload, None).await {
                    eprintln!("[notifications] push failed: {why}");
                }
            });
        }
    }
    let keys = ctx.db.read(notifications::unseen_keys).await.unwrap_or_default();
    http::ok(json!({ "ok": true, "recorded": written.is_some(), "row": written, "unseen": keys.len(), "unseenKeys": keys }))
}

fn vapid_subject_variable() -> Option<String> {
    std::env::var("VAPID_SUBJECT").ok()
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[test]
    fn push_is_signed_for_the_subject_of_the_variable() {
        std::env::set_var("VAPID_SUBJECT", "mailto:me@example.org");
        assert_eq!(vapid_subject_variable().as_deref(), Some("mailto:me@example.org"));
        std::env::remove_var("VAPID_SUBJECT");
        assert_eq!(vapid_subject_variable(), None);
    }
}
