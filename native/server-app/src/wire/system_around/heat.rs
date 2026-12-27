//! The live wiring of the heat ladder: its beat and its routes
//! (`server/routes/machine-heat.ts`).
//!
//! Off with `TOPICS_HEAT=0`, in a quiet copy and on a test server; the routes
//! answer a calm computer there. Hobby projects (paused first, and the only ones
//! whose detached jobs are paused too) are listed in `.state/machine-heat.json`:
//! `{ "pauseFirst": ["/path/to/project"] }`.

mod host;

use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::http::HeaderMap;
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::js::now_ms;
use topics_server_core::{Ctx, Reply};
use topics_server_metering::machine::heat::{HeatSnapshot, MachineHeat};
use topics_server_shared::server::shutdown_hooks::ShutdownHooks;
use topics_server_shared::server::turn_ceiling::machine_noun;

use crate::wire::chat_around::person::Person;
use crate::App;

const BEAT: Duration = Duration::from_secs(10);

/// The ladder, when this server runs one.
#[derive(Default)]
pub(crate) struct Heat(Option<Arc<MachineHeat>>);

fn ladder(app: &App) -> Option<Arc<MachineHeat>> {
    app.services.find::<Heat>().and_then(|h| h.0.clone())
}

/// How far up the ladder is: 0 when calm or off.
pub(crate) fn level(app: &App) -> u8 {
    ladder(app).map_or(0, |h| h.level())
}

fn off() -> bool {
    let is = |name: &str, value: &str| std::env::var(name).is_ok_and(|v| v.trim() == value);
    let quiet = std::env::var("TOPICS_QUIET").is_ok_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"));
    is("TOPICS_HEAT", "0") || is("TOPICS_E2E", "1") || quiet
}

pub(super) fn install(app: &Arc<App>) {
    let heat = (!off()).then(|| Arc::new(MachineHeat::new(Arc::new(host::Host::new(Arc::downgrade(app))), machine_noun())));
    // What was paused or slowed comes back with the server.
    if let Some(heat) = heat.clone() {
        app.services.get::<ShutdownHooks>().register("machine-heat", move || async move {
            let _ = tokio::task::spawn_blocking(move || heat.restore()).await;
        });
    }
    app.services.put(Arc::new(Heat(heat)));
}

pub(super) fn start(app: &Arc<App>) {
    let Some(heat) = ladder(app) else { return };
    tokio::spawn(async move {
        let mut beat = tokio::time::interval(BEAT);
        beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        beat.tick().await;
        loop {
            beat.tick().await;
            let heat = heat.clone();
            if let Err(error) = tokio::task::spawn_blocking(move || heat.tick()).await {
                eprintln!("[heat] tick failed: {error}");
            }
        }
    });
}

/// «Mac busy · build · ~4 min» (`shared/machine-heat-words.ts`), in Italian.
fn signal(heat: &HeatSnapshot, now: i64) -> String {
    let mut head: Vec<char> = format!("{} carico", heat.machine).chars().collect(); // allow-italian: the words of the top-bar menu
    if let Some(first) = head.first_mut() {
        *first = first.to_ascii_uppercase();
    }
    let head: String = head.into_iter().collect();
    let Some(kind) = heat.cause.as_ref().and_then(|c| c.kind) else { return head };
    let kind = match kind {
        "compile" => "compilazione", // allow-italian: the words of the top-bar menu
        "check" => "controllo",    // allow-italian: the words of the top-bar menu
        other => other,
    };
    let left = heat.resume_at.filter(|at| *at > now).map(|at| {
        let min = (at - now + 59_999) / 60_000;
        match (min / 60, min % 60) {
            (0, _) => format!("~{min} min"),
            (hours, 0) => format!("~{hours} h"),
            (hours, rest) => format!("~{hours} h {rest} min"),
        }
    });
    [Some(head), Some(kind.to_string()), left].into_iter().flatten().collect::<Vec<_>>().join(" · ")
}

async fn read(app: Arc<App>) -> Response {
    let snapshot = ladder(&app).map_or_else(|| HeatSnapshot::calm(machine_noun()), |h| h.snapshot());
    let waiting = crate::wire::turn_ceiling::door(&app).and_then(|d| d.ceiling().map(|c| c.queued())).unwrap_or_default();
    let owner = app.ctx.db.read_blocking(|db| {
        use topics_server_shared::services::app_settings::{get_app_settings, resolve_owner_names};
        Ok(resolve_owner_names(&get_app_settings(db)).into_iter().next())
    });
    let mut body = json!(snapshot);
    body["waiting"] = json!(waiting);
    body["signal"] = json!((snapshot.level > 0).then(|| signal(&snapshot, now_ms())));
    body["ownerName"] = json!(owner.ok().flatten());
    Reply::json(body)
}

fn from_person(app: &Arc<App>, ctx: &Ctx, headers: &HeaderMap) -> bool {
    tokio::task::block_in_place(|| Person::new(app, ctx).by_interface(headers))
}

async fn choose(app: Arc<App>, ctx: Ctx, headers: HeaderMap, body: Bytes) -> Response {
    if !from_person(&app, &ctx, &headers) {
        return Reply::json_status(403, Person::only_body("choosing what to pause for load"));
    }
    let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let pause = match parsed["choice"].as_str() {
        Some("pause") => true,
        Some("leave") => false,
        _ => return Reply::json_status(400, json!({ "error": "choice must be pause or leave" })),
    };
    let heat = ladder(&app);
    let ok = tokio::task::spawn_blocking(move || heat.is_some_and(|h| h.choose(pause))).await.unwrap_or(false);
    Reply::json(json!({ "ok": ok }))
}

async fn resume(app: Arc<App>, ctx: Ctx, headers: HeaderMap, body: Bytes) -> Response {
    if !from_person(&app, &ctx, &headers) {
        return Reply::json_status(403, Person::only_body("resuming work held for load"));
    }
    let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let Some(session_key) = parsed["sessionKey"].as_str().filter(|s| !s.is_empty()).map(str::to_string) else {
        return Reply::json_status(400, json!({ "error": "sessionKey required" }));
    };
    if let Some(ceiling) = crate::wire::turn_ceiling::door(&app).and_then(|d| d.ceiling().cloned()) {
        ceiling.release(&session_key);
    }
    if let Some(heat) = ladder(&app) {
        let _ = tokio::task::spawn_blocking(move || heat.resume_session(&session_key)).await;
    }
    Reply::json(json!({ "ok": true }))
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let (a, b, c) = (app.clone(), app.clone(), app.clone());
    Router::new()
        .route("/api/machine/heat", get(move || read(a.clone())))
        .route("/api/machine/heat/choice", post(move |ctx: Ctx, headers: HeaderMap, body: Bytes| choose(b.clone(), ctx, headers, body)))
        .route("/api/machine/heat/resume", post(move |ctx: Ctx, headers: HeaderMap, body: Bytes| resume(c.clone(), ctx, headers, body)))
}
