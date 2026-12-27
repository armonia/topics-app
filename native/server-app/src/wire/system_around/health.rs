//! `GET /api/system/health` (`server/routes/status.ts` over
//! `shared/system-health.ts`): one reading per subsystem, in a fixed order. A
//! probe reads what the server already holds; only the bridges are dialled.

use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use axum::response::Response;
use axum::routing::get;
use axum::Router;
use serde_json::{json, Value};
use topics_server_browser::{BrowserEngine as _, ChromiumEngine};
use topics_server_core::{js, Reply};
use topics_server_metering::machine::fleet::Fleet;
use topics_server_native_agent::access::{self, login_source::claude_login_source};
use topics_server_relay::service::RelayService;

use crate::{App, Ctx};

const SOCKET_TIMEOUT_MS: u64 = 200;
const LOGIN_TTL_MS: i64 = 10 * 60_000;

/// The Claude login, read when someone asks and at most every ten minutes.
type Login = Arc<Mutex<(Option<&'static str>, i64)>>;

fn reading(state: &str, reason: &str) -> Value {
    json!({ "state": state, "reason": reason })
}

fn with(state: &str, reason: &str, params: Value) -> Value {
    json!({ "state": state, "reason": reason, "params": params })
}

fn failed(message: &str) -> Value {
    json!({
        "state": "error", "reason": "probe-failed", "params": { "message": message },
        "lastError": { "message": message, "at": js::iso_time(js::now_ms()) },
    })
}

#[cfg(unix)]
async fn dial(path: &str) -> std::io::Result<()> {
    tokio::net::UnixStream::connect(path).await.map(drop)
}

#[cfg(windows)]
async fn dial(path: &str) -> std::io::Result<()> {
    tokio::net::windows::named_pipe::ClientOptions::new().open(path).map(drop)
}

async fn bridge(path: &str) -> Value {
    match tokio::time::timeout(Duration::from_millis(SOCKET_TIMEOUT_MS), dial(path)).await {
        Ok(Ok(())) => reading("ok", "socket-ready"),
        Ok(Err(error)) => failed(&error.to_string()),
        Err(_) => {
            let message = format!("Probe exceeded {SOCKET_TIMEOUT_MS} ms");
            json!({
                "state": "warn", "reason": "timeout", "params": { "timeoutMs": SOCKET_TIMEOUT_MS },
                "lastError": { "message": message, "at": js::iso_time(js::now_ms()) },
            })
        }
    }
}

/// The socket a test points the pty bridge probe at, in place of the real one.
#[derive(Default)]
pub(super) struct PtyBridgeSocket(pub(super) std::sync::Mutex<Option<String>>);

async fn pty_bridge(app: &App) -> Value {
    let staged = app.services.find::<PtyBridgeSocket>().and_then(|s| s.0.lock().unwrap_or_else(|p| p.into_inner()).clone());
    let socket = staged.or_else(|| app.services.find::<Fleet>().and_then(|f| f.socket_path("pty-bridge"))).unwrap_or_default();
    if !Path::new(&socket).exists() {
        return with("error", "socket-missing", json!({ "path": socket }));
    }
    bridge(&socket).await
}

async fn ai_bridge(app: &App) -> Value {
    let Some(socket) = app.services.find::<Fleet>().and_then(|f| f.socket_path("ai-bridge")) else { return reading("off", "not-configured") };
    if !Path::new(&socket).exists() {
        return with("error", "socket-missing", json!({ "path": socket }));
    }
    bridge(&socket).await
}

fn browser(app: &App) -> Value {
    let engine = app.services.find::<ChromiumEngine>();
    if let Some((message, at)) = engine.as_ref().and_then(|e| e.last_launch_failure()) {
        let failure = json!({ "message": message, "at": at });
        return json!({ "state": "error", "reason": "browser-launch-failed", "params": failure, "lastError": failure });
    }
    if engine.is_some_and(|e| e.is_launched()) {
        reading("ok", "browser-running")
    } else {
        reading("off", "browser-never-started")
    }
}

fn relay(app: &App) -> Value {
    match app.services.find::<RelayService>() {
        Some(relay) if relay.configured_url().is_some_and(|u| !u.is_empty()) => {
            if relay.connected() {
                reading("ok", "connected")
            } else {
                reading("warn", "not-connected")
            }
        }
        _ => reading("off", "not-configured"),
    }
}

fn watcher(app: &App) -> Value {
    let (watched, error) = app.services.find::<crate::wire::files::WatcherReport>().map_or((0, None), |w| w.read());
    match error {
        Some(error) => json!({
            "state": "error", "reason": "watcher-failed",
            "params": { "project": error["projectPath"], "message": error["message"] },
            "lastError": error,
        }),
        None => with("ok", "watching", json!({ "projects": watched })),
    }
}

fn claude_cli(app: &Arc<App>, login: &Login) -> Value {
    if !crate::wire::mcp::claude_installed(app) {
        return reading("off", "not-installed");
    }
    let mut cached = login.lock().unwrap_or_else(PoisonError::into_inner);
    if cached.1 <= js::now_ms() {
        *cached = (access::installed().and_then(|a| claude_login_source(&a.auth)), js::now_ms() + LOGIN_TTL_MS);
    }
    match cached.0 {
        Some("keychain") => reading("ok", "login-found-keychain"),
        Some(_) => reading("ok", "login-found-file"),
        None => reading("error", "login-missing"),
    }
}

fn database(app: &App) -> Value {
    match std::fs::metadata(topics_server_db::database_file_path(&app.ctx.data_dir, false)) {
        Ok(meta) => with("ok", "database-readable", json!({ "sizeKb": meta.len().div_ceil(1024) })),
        Err(error) => failed(&error.to_string()),
    }
}

async fn health(app: Arc<App>, started_at: i64, login: Login) -> Response {
    let (pty, ai) = tokio::join!(pty_bridge(&app), ai_bridge(&app));
    // The claude binary and its login are looked up on disk: off the async workers.
    let looking = app.clone();
    let claude = tokio::task::spawn_blocking(move || claude_cli(&looking, &login)).await.unwrap_or_else(|e| failed(&e.to_string()));
    let subsystems: Vec<Value> = [
        ("server", with("ok", "ready", json!({ "seconds": (js::now_ms() - started_at) / 1000 }))),
        ("pty-bridge", pty),
        ("ai-bridge", ai),
        ("browser-engines", browser(&app)),
        ("relay", relay(&app)),
        ("watcher", watcher(&app)),
        ("claude-cli", claude),
        ("database", database(&app)),
    ]
    .into_iter()
    .map(|(id, mut entry)| {
        entry["id"] = json!(id);
        entry
    })
    .collect();
    Reply::json_status(200, json!({ "checkedAt": js::iso_time(js::now_ms()), "subsystems": subsystems }))
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let (started_at, login, app) = (js::now_ms(), Login::default(), app.clone());
    Router::new().route("/api/system/health", get(move || health(app.clone(), started_at, login.clone())))
}
