//! `server/routes/e2e.ts`: the verbs a test drives and no real client can
//! reach. With `TOPICS_E2E` unset none of them is registered, so they answer
//! 404: `reset` empties every table and must not exist on a person's server.
//!
//! The verbs that need the private state of one area stay in that area
//! (terminals, machines, claude-cloud, card-session, seed-message).

mod cards;
mod data;
mod switches;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};

use axum::body::Bytes;
use axum::extract::Request;
use axum::middleware::Next;
use axum::response::Response;
use axum::{Extension, Router};
use serde_json::{json, Value};
use topics_server_core::{Ctx, Reply};
use topics_server_providers::core::procs::clear_session_cli_pid;
use topics_server_system_around::product::text::{apply_route_fault, current_route_fault, read_route_fault, set_route_fault};

use crate::App;

/// What the test routes left behind and `reset` takes back.
#[derive(Default)]
struct Left {
    /// Session keys whose CLI pid a route registered.
    cli_keys: Mutex<HashSet<String>>,
    /// The children `session-usage` started, by session key.
    children: Mutex<HashMap<String, std::process::Child>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

impl Left {
    fn release(&self) {
        for (_, mut child) in lock(&self.children).drain() {
            let _ = child.kill();
            let _ = child.wait();
        }
        for key in lock(&self.cli_keys).drain() {
            clear_session_cli_pid(&key);
        }
    }
}

fn enabled() -> bool {
    std::env::var("TOPICS_E2E").is_ok_and(|v| v == "1")
}

/// A refusal as `ctx.json` answers it: never stored, like every answer of these routes.
fn refuse(status: u16, message: &str) -> Response {
    Reply::json_status(status, json!({ "error": message }))
}

/// `await req.json().catch(() => null)`.
fn body_of(body: &Bytes) -> Value {
    serde_json::from_slice(body).unwrap_or(Value::Null)
}

/// A string field that is there and not empty.
fn text(body: &Value, key: &str) -> Option<String> {
    body.get(key).and_then(Value::as_str).filter(|v| !v.is_empty()).map(str::to_string)
}

pub(super) fn install(app: &Arc<App>) {
    app.services.put(Arc::new(Left::default()));
    set_route_fault(read_route_fault(|name| std::env::var(name).ok()));
}

/// The latency fault of `check:route-latency`, armed from the environment or by its route.
pub(super) async fn route_fault(request: Request, next: Next) -> Response {
    if let Some(fault) = current_route_fault() {
        apply_route_fault(request.uri().path(), Some(&fault)).await;
    }
    next.run(request).await
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    routes(app, enabled())
}

fn routes(app: &Arc<App>, on: bool) -> Router<Ctx> {
    if !on {
        return Router::new();
    }
    Router::new().merge(switches::router()).merge(data::router()).merge(cards::router()).layer(Extension(app.clone()))
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use axum::handler::Handler;
    use axum::http::Request;
    use axum::routing::any_service;
    use topics_server_core::js::{iso_time, now_ms};

    use super::*;

    async fn status(app: &Arc<App>, on: bool) -> u16 {
        let router = routes(app, on).with_state(app.ctx.clone());
        let request = Request::builder().method("POST").uri("/api/test/reset").body(Body::empty()).expect("request");
        Handler::call(any_service(router), request, ()).await.status().as_u16()
    }

    /// @covers E2E-GATE-03
    /// The routes wipe the database: without `TOPICS_E2E=1` they do not exist.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_test_routes_are_there_only_for_a_test_server() {
        let app = crate::wire::nodes::test_app("test-surface-gate");
        assert_eq!(status(&app, false).await, 404);
        assert_eq!(status(&app, true).await, 409, "no checkpoint yet");
    }

    /// A card postponed with `wakeAt` comes back to Todo on the scheduler's beat.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_postponed_card_comes_back_when_its_time_comes() {
        let app = crate::wire::nodes::test_app("wake-beat");
        let due = iso_time(now_ms() + 3_600_000);
        app.ctx
            .db
            .write(move |db| {
                db.execute(
                    "INSERT INTO tasks (id, project_id, text, status, wake_at, created_at, updated_at) VALUES ('later', 'p', 'wake me', 'backlog', ?1, 'x', 'x')",
                    [&due],
                )
            })
            .await
            .expect("card");
        let column = || app.ctx.db.read(|db| db.query_row("SELECT status FROM tasks WHERE id = 'later'", [], |r| r.get::<_, String>(0)));
        let beat = |ahead: i64| {
            let app = app.clone();
            tokio::task::spawn_blocking(move || crate::wire::metering::test_advance(&app, Some(now_ms() + ahead)))
        };
        beat(0).await.expect("beat").expect("scheduler");
        assert_eq!(column().await.expect("read"), "backlog", "not due yet");
        beat(7_200_000).await.expect("beat").expect("scheduler");
        assert_eq!(column().await.expect("read"), "todo");
    }
}
