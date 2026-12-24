//! The server without Bun (`TOPICS_RUST_SOLO=1`).
//!
//! Whatever still asks Bun something, by proxy or by `Bun::call`, reaches a
//! listener of this process that answers 501 and says so in the log: a route not
//! ported is seen, never hidden. When nothing gets there any more, the port is done.

use std::path::PathBuf;

use axum::extract::Request;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::dirs;
use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};

use crate::config::Config;
use crate::Error;

pub fn enabled() -> bool {
    std::env::var("TOPICS_RUST_SOLO").is_ok_and(|v| v == "1")
}

/// Where Bun would have been.
pub async fn stand_in() -> Result<u16, Error> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let router = Router::new().fallback(not_ported);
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

/// Creates or migrates the database, before anything opens it.
pub fn open_database(config: &Config) -> Result<PathBuf, Error> {
    let options = OpenOptions { data_dir: dirs::data_dir(&config.root), migrations: MigrationSource::default(), retired: false, fenced: false };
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
