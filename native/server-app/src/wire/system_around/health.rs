//! `GET /api/system/health` (`server/routes/status.ts`, `shared/system-health.ts`):
//! one reading per subsystem, each read at the request.

use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use axum::response::Response;
use axum::routing::get;
use axum::Router;
use serde_json::{json, Value};
use topics_server_claude_code::bridge::client::AiBridgeClient;
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::{Ctx, Reply};
use topics_server_files::watch::Watchers;
use topics_server_metering::machine::fleet::Fleet;
use topics_server_native_agent::access::login_source::claude_login_source;
use topics_server_native_agent::access::Access;
use topics_server_relay::service::RelayService;
use topics_server_usage::agents::{detect, Machine};

use crate::App;

/// How long a bridge has to take a connection.
const CONNECT_LIMIT: Duration = Duration::from_millis(200);
/// The login is looked for at most this often: one `security` call on a Mac.
const LOGIN_TTL: Duration = Duration::from_secs(600);

fn reading(id: &str, state: &str, reason: &str) -> Value {
    json!({ "id": id, "state": state, "reason": reason })
}

fn with(mut reading: Value, key: &str, value: Value) -> Value {
    reading[key] = value;
    reading
}

fn failed(id: &str, message: &str) -> Value {
    let said = with(reading(id, "error", "probe-failed"), "params", json!({ "message": message }));
    with(said, "lastError", json!({ "message": message, "at": iso_time(now_ms()) }))
}

fn timed_out(id: &str) -> Value {
    let message = format!("Probe exceeded {} ms", CONNECT_LIMIT.as_millis());
    let said = with(reading(id, "warn", "timeout"), "params", json!({ "timeoutMs": CONNECT_LIMIT.as_millis() as u64 }));
    with(said, "lastError", json!({ "message": message, "at": iso_time(now_ms()) }))
}

#[cfg(unix)]
async fn connect(path: &str) -> std::io::Result<()> {
    tokio::net::UnixStream::connect(path).await.map(drop)
}

#[cfg(windows)]
async fn connect(path: &str) -> std::io::Result<()> {
    tokio::net::windows::named_pipe::ClientOptions::new().open(path).map(drop)
}

/// A bridge answers when its socket takes a connection.
async fn bridge(id: &str, socket: &str) -> Value {
    match tokio::time::timeout(CONNECT_LIMIT, connect(socket)).await {
        Ok(Ok(())) => reading(id, "ok", "socket-ready"),
        Ok(Err(error)) => failed(id, &error.to_string()),
        Err(_) => timed_out(id),
    }
}

/// A named pipe is not a file of its folder.
fn socket_there(path: &str) -> bool {
    cfg!(windows) || std::path::Path::new(path).exists()
}

/// The socket a test points the pty bridge probe at, in place of the real one.
#[derive(Default)]
pub(super) struct PtyBridgeSocket(pub(super) Mutex<Option<String>>);

async fn pty_bridge(socket: Option<String>) -> Value {
    match socket {
        Some(socket) if socket_there(&socket) => bridge("pty-bridge", &socket).await,
        missing => with(reading("pty-bridge", "error", "socket-missing"), "params", json!({ "path": missing.unwrap_or_default() })),
    }
}

/// `used`: the server has talked to the broker since it started.
async fn ai_bridge(socket: Option<String>, used: bool) -> Value {
    match socket {
        Some(socket) if socket_there(&socket) => bridge("ai-bridge", &socket).await,
        Some(socket) if used => with(reading("ai-bridge", "error", "socket-missing"), "params", json!({ "path": socket })),
        _ => reading("ai-bridge", "off", "not-configured"),
    }
}

fn browser() -> Value {
    let (running, failure) = topics_server_browser::slice::engine_registry().sidecar.status();
    match failure {
        Some((message, at)) => {
            let failure = json!({ "message": message, "at": at });
            with(with(reading("browser-engines", "error", "browser-launch-failed"), "params", failure.clone()), "lastError", failure)
        }
        None if running => reading("browser-engines", "ok", "browser-running"),
        None => reading("browser-engines", "off", "browser-never-started"),
    }
}

fn relay(app: &App) -> Value {
    match app.services.find::<RelayService>() {
        Some(relay) if relay.configured_url().is_some_and(|u| !u.is_empty()) => match relay.connected() {
            true => reading("relay", "ok", "connected"),
            false => reading("relay", "warn", "not-connected"),
        },
        _ => reading("relay", "off", "not-configured"),
    }
}

fn watcher(app: &App) -> Value {
    let (watched, error) = app.services.find::<Watchers>().map(|w| w.tree_health()).unwrap_or_default();
    match error {
        Some(error) => {
            let params = json!({ "project": error["projectPath"], "message": error["message"] });
            with(with(reading("watcher", "error", "watcher-failed"), "params", params), "lastError", error)
        }
        None => with(reading("watcher", "ok", "watching"), "params", json!({ "projects": watched })),
    }
}

fn claude_login(app: &App) -> Option<&'static str> {
    static LAST: Mutex<Option<(Instant, Option<&'static str>)>> = Mutex::new(None);
    let mut last = LAST.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some((_, source)) = last.filter(|(at, _)| at.elapsed() < LOGIN_TTL) {
        return source;
    }
    let source = app.services.find::<Access>().and_then(|access| claude_login_source(&access.auth));
    *last = Some((Instant::now(), source));
    source
}

/// Blocking: it looks for the programs on disk.
fn claude_cli(app: &App) -> Value {
    let var = |name: &str| std::env::var(name).ok();
    let found = app.ctx.db.read_blocking(|db| Ok(detect(db, &Machine { home: &app.ctx.home, windows: cfg!(windows), var: &var })));
    let found = match found {
        Ok(found) => found,
        Err(error) => return failed("claude-cli", &error.to_string()),
    };
    let installed = found.as_array().is_some_and(|all| all.iter().any(|a| a["id"] == "claude-code" && a["installed"] == true));
    if !installed {
        return reading("claude-cli", "off", "not-installed");
    }
    match claude_login(app) {
        Some("keychain") => reading("claude-cli", "ok", "login-found-keychain"),
        Some(_) => reading("claude-cli", "ok", "login-found-file"),
        None => reading("claude-cli", "error", "login-missing"),
    }
}

fn database(app: &App) -> Value {
    let path = app.ctx.db.read_blocking(|db| db.query_row("SELECT file FROM pragma_database_list WHERE name = 'main'", [], |r| r.get::<_, String>(0)));
    match path.map_err(|e| e.to_string()).and_then(|p| std::fs::metadata(p).map_err(|e| e.to_string())) {
        Ok(file) => with(reading("database", "ok", "database-readable"), "params", json!({ "sizeKb": file.len().div_ceil(1024) })),
        Err(error) => failed("database", &error),
    }
}

async fn health(app: Arc<App>, started: Instant) -> Response {
    let fleet = app.services.find::<Fleet>();
    let socket = |kind: &str| fleet.as_ref().and_then(|f| f.socket_path(kind));
    let staged = app.services.find::<PtyBridgeSocket>().and_then(|s| s.0.lock().unwrap_or_else(PoisonError::into_inner).clone());
    let used = app.services.find::<AiBridgeClient>().is_some_and(|c| c.daemon_pid().is_some());
    let (pty, ai) = tokio::join!(pty_bridge(staged.or_else(|| socket("pty-bridge"))), ai_bridge(socket("ai-bridge"), used));
    let asked = app.clone();
    let slow = tokio::task::spawn_blocking(move || (claude_cli(&asked), database(&asked))).await;
    let Ok((claude, database)) = slow else { return Reply::error(500, "health could not be read") };
    let server = with(reading("server", "ok", "ready"), "params", json!({ "seconds": started.elapsed().as_secs() }));
    let subsystems = [server, pty, ai, browser(), relay(&app), watcher(&app), claude, database];
    Reply::json(json!({ "checkedAt": iso_time(now_ms()), "subsystems": subsystems }))
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    static STARTED: OnceLock<Instant> = OnceLock::new();
    let (app, started) = (app.clone(), *STARTED.get_or_init(Instant::now));
    Router::new().route("/api/system/health", get(move || health(app.clone(), started)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn a_bridge_is_read_by_whether_its_socket_takes_a_connection() {
        let path = std::env::temp_dir().join(format!("health-{}.sock", std::process::id()));
        let at = path.to_string_lossy().into_owned();
        let _ = std::fs::remove_file(&path);
        let missing = pty_bridge(Some(at.clone())).await;
        assert_eq!((&missing["reason"], &missing["params"]["path"]), (&json!("socket-missing"), &json!(at)));
        assert_eq!(ai_bridge(Some(at.clone()), false).await["reason"], "not-configured");
        assert_eq!(ai_bridge(Some(at.clone()), true).await["reason"], "socket-missing");
        let listener = std::os::unix::net::UnixListener::bind(&path).expect("bind");
        assert_eq!(pty_bridge(Some(at.clone())).await["state"], "ok");
        // The file of a bridge that died stays behind: a connection is refused.
        drop(listener);
        assert_eq!(ai_bridge(Some(at), false).await["reason"], "probe-failed");
        let _ = std::fs::remove_file(&path);
    }
}
