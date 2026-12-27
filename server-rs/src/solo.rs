//! The server without Bun (`TOPICS_RUST_SOLO=1`).
//!
//! Whatever still asks Bun something, by proxy or by `Bun::call`, reaches a
//! listener of this process. A route of Bun still to port (`NOT_PORTED`) answers
//! 501 and says so in the log: it is seen, never hidden. Anything else is the 404
//! Bun gives a path nobody serves. When `NOT_PORTED` is empty, the port is done.

use std::path::{Path, PathBuf};

use axum::extract::Request;
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::dirs;
use topics_server_db::{unknown_migrations, Database, MigrationSource, OpenOptions, SystemEnv};
use topics_server_fleet::primary::markers::{read_retired, RetiredPhase};

use crate::config::Config;
use crate::Error;

pub fn enabled() -> bool {
    std::env::var("TOPICS_RUST_SOLO").is_ok_and(|v| v == "1")
}

/// Where Bun would have been.
pub async fn stand_in() -> Result<u16, Error> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let router = Router::new().route("/__front/publish", axum::routing::post(crate::solo_hub::publish)).fallback(not_ported);
    tokio::spawn(async move {
        if let Err(error) = axum::serve(listener, router).await {
            eprintln!("[solo] stand-in: {error}");
        }
    });
    Ok(port)
}

/// The routes Bun serves and this server does not yet: the whole gap, by name.
const NOT_PORTED: [&str; 0] = [];

/// Test-only routes of Bun, and the internal calls between the two processes.
const NOT_PORTED_UNDER: [&str; 2] = ["/api/test/", "/__"];

async fn not_ported(request: Request) -> Response {
    let path = request.uri().path();
    if !NOT_PORTED.contains(&path) && !NOT_PORTED_UNDER.iter().any(|p| path.starts_with(p)) {
        // An API route no area claimed answers 404 as in Bun, and is still said:
        // the sentinel counts them, and a route left behind would look like this.
        // No route of Bun answers `OPTIONS` either: outside the desktop shell this 404 is its answer.
        if path.starts_with("/api/") && request.method() != Method::OPTIONS {
            topics_server_app::say_not_ported(&format!("{} {path}", request.method()));
        }
        return bun_not_found();
    }
    let line = format!("{} {}", request.method(), request.uri().path());
    topics_server_app::say_not_ported(&line);
    let body = json!({ "error": format!("not ported: {line}") }).to_string();
    (StatusCode::NOT_IMPLEMENTED, [(header::CONTENT_TYPE, "application/json")], body).into_response()
}

/// The preflight of the desktop shell, which calls across origins (`boot/http.ts`).
/// The access gate lets `OPTIONS` through, and no route of its own answers it.
pub async fn preflight(req: Request, next: Next) -> Response {
    match preflight_answer(&req) {
        Some(answer) => answer,
        None => next.run(req).await,
    }
}

fn preflight_answer(req: &Request) -> Option<Response> {
    if req.method() != Method::OPTIONS || !req.uri().path().starts_with("/api/") {
        return None;
    }
    let origin = req.headers().get(header::ORIGIN)?;
    // `isDesktopShellOrigin`.
    if !matches!(origin.to_str(), Ok("tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost")) {
        return None;
    }
    let requested = req.headers().get(header::ACCESS_CONTROL_REQUEST_HEADERS).cloned();
    let mut res = StatusCode::NO_CONTENT.into_response();
    let head = res.headers_mut();
    head.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
    head.insert(header::ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS"));
    head.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, requested.unwrap_or_else(|| HeaderValue::from_static("Content-Type, Authorization")));
    head.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
    head.insert(header::VARY, HeaderValue::from_static("Origin, Access-Control-Request-Headers"));
    Some(res)
}

/// The 404 of Bun's last handler, header for header.
fn bun_not_found() -> Response {
    (StatusCode::NOT_FOUND, [(header::CONTENT_TYPE, "text/plain;charset=utf-8")], "Not Found").into_response()
}

/// A checkout with migrations this binary does not carry has a newer schema than
/// the code here reads and writes: refused before anything is touched.
pub fn refuse_newer_checkout(root: &Path) -> Result<(), Error> {
    let dir = root.join("server/db/migrations");
    let unknown = unknown_migrations(&dir).map_err(|e| format!("migrations of {}: {e}", dir.display()))?;
    if unknown.is_empty() {
        return Ok(());
    }
    Err(format!(
        "refusing to start: {} has {} migration(s) this binary does not embed ({}). Build the Rust server from this checkout, or go back to Bun (bun run server:bun)",
        root.display(),
        unknown.len(),
        unknown.join(", ")
    )
    .into())
}

/// Creates or migrates the database, before anything opens it.
pub fn open_database(config: &Config) -> Result<PathBuf, Error> {
    let retired = read_retired(&dirs::app_data_dir()).is_some_and(|fence| fence.phase == RetiredPhase::SetAside);
    let options = OpenOptions { data_dir: dirs::data_dir(&config.root), migrations: MigrationSource::default(), retired, fenced: false };
    let database = Database::open(&options, &SystemEnv).map_err(|e| format!("database: {e}"))?;
    let path = database.opened().path.clone();
    database.close(&SystemEnv).map_err(|e| format!("database: {e}"))?;
    Ok(path)
}

/// What Bun answers to `/__front/gate`: without Bun the gate is always on.
pub fn gate_info(database: &std::path::Path) -> Value {
    json!({
        "enabled": true,
        "db": database,
        "stateFile": dirs::topics_home().join("daemon-state.json"),
        "authOff": std::env::var("TOPICS_AUTH_OFF").is_ok_and(|v| v == "1"),
        "allowedOrigins": std::env::var("TOPICS_ALLOWED_ORIGINS").unwrap_or_default(),
    })
}
