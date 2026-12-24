//! The server without Bun (`TOPICS_RUST_SOLO=1`).
//!
//! Whatever still asks Bun something, by proxy or by `Bun::call`, reaches a
//! listener of this process that answers 501 and says so in the log: a route not
//! ported is seen, never hidden. When nothing gets there any more, the port is done.

use std::path::PathBuf;

use axum::extract::Request;
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::dirs;
use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};
use topics_server_fleet::primary::markers::{read_retired, RetiredPhase};

use crate::config::Config;
use crate::{App, Error};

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

async fn not_ported(request: Request) -> Response {
    let line = format!("{} {}", request.method(), request.uri().path());
    eprintln!("[solo] not ported: {line}");
    let body = json!({ "error": format!("not ported: {line}") }).to_string();
    (StatusCode::NOT_IMPLEMENTED, [(header::CONTENT_TYPE, "application/json")], body).into_response()
}

/// The preflight of the desktop shell, which calls across origins (`boot/http.ts`).
/// The access gate lets `OPTIONS` through, and no route of its own answers it.
pub fn before_the_bundle(_app: &App, req: &Request) -> Option<Response> {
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

/// Paths whose only method in Bun is ported: any other one is its 404, not a
/// route still to port (`routes/heavy-slot.ts`).
const POST_ONLY: [&str; 3] = ["/api/heavy-slot/acquire", "/api/heavy-slot/renew", "/api/heavy-slot/release"];

/// A bundle file that is not there is not an unported route: Bun says 404.
pub fn after_the_bundle(app: &App, req: &Request) -> Option<Response> {
    let path = req.uri().path();
    if POST_ONLY.contains(&path) && req.method() != Method::POST {
        return Some(bun_not_found());
    }
    let bundled = path.starts_with("/assets/") || path.starts_with("/icons/");
    let reading = req.method() == Method::GET || req.method() == Method::HEAD;
    // Only plain names are looked up: anything else keeps its 501.
    let plain = !path.contains(['%', '\\', '\0']) && path.split('/').all(|s| s != "..");
    (bundled && reading && plain && !app.config.public_dir.join(path.trim_start_matches('/')).is_file())
        .then(bun_not_found)
}

/// The 404 of Bun's last handler, header for header.
fn bun_not_found() -> Response {
    (StatusCode::NOT_FOUND, [(header::CONTENT_TYPE, "text/plain;charset=utf-8")], "Not Found").into_response()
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
