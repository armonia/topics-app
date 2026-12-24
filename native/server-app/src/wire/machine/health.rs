//! `/api/system/agents-health`: the rows, the files and the MCP fleet's status,
//! behind the 30 s stale-while-revalidate cache of Bun.

use std::sync::Arc;
use std::time::Duration;

use axum::extract::Request;
use axum::http::Method;
use axum::response::Response;
use axum::routing::{any, MethodRouter};
use serde_json::Value;
use topics_server_core::{Ctx, Reply};
use topics_server_machine::stale::{Read, Stale};
use topics_server_machine::{health, Env};
use topics_server_native_agent::mcp::McpFleet;

use crate::App;

const TTL: Duration = Duration::from_secs(30);
const LOAD_TIMEOUT: Duration = Duration::from_secs(30);

struct Report {
    app: Arc<App>,
    env: Env,
    cache: Stale<Value>,
}

/// One read of every source. `None` (logged) keeps the previous answer.
fn load(app: &App, env: &Env) -> Option<Value> {
    let read = || -> Result<Value, String> {
        // Without the fleet no tool would look down: no answer instead.
        let fleet = app.services.find::<McpFleet>().ok_or("not wired: server-native-agent::McpFleet")?;
        let rows = app.ctx.db.read_blocking(|db| Ok(health::read_db(db))).map_err(|e| e.to_string())??;
        health::read(env, &app.root, rows, &fleet.status())
    };
    read().map_err(|error| eprintln!("[system-health] {error}")).ok()
}

fn body(read: Read<Value>) -> Value {
    let mut value = read.value;
    if let Some(map) = value.as_object_mut().filter(|_| read.stale) {
        map.insert("stale".into(), true.into());
        map.insert("ageMs".into(), (read.age.as_millis() as u64).into());
    }
    value
}

async fn answer(report: Arc<Report>, req: Request) -> Response {
    if req.method() != Method::GET {
        return super::not_found();
    }
    let fresh = health::wants_fresh(req.uri().query().unwrap_or_default());
    // Files, SQLite and the wait for the first load: off the threads that move bytes.
    let answered = tokio::task::spawn_blocking(move || {
        if fresh {
            report.cache.delete();
        }
        let (app, env) = (report.app.clone(), report.env.clone());
        report.cache.get(move || load(&app, &env))
    })
    .await;
    match answered {
        Ok(Some(read)) => Reply::json(body(read)),
        _ => Reply::error(500, "Internal server error"),
    }
}

pub fn route(app: &Arc<App>, env: Env) -> MethodRouter<Ctx> {
    let report = Arc::new(Report { app: app.clone(), env, cache: Stale::new(TTL, LOAD_TIMEOUT) });
    any(move |req: Request| answer(report, req))
}
