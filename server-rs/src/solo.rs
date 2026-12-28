//! The server without Bun (`TOPICS_RUST_SOLO=1`).
//!
//! Whatever still asks Bun something, by proxy or by `Bun::call`, reaches a
//! listener of this process. A route Bun serves and no area here claimed is said in
//! the log and to the sentinel: it is seen, never hidden. An address Bun does not
//! know either is the 404 Bun gives it, and nothing else.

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

/// What Bun serves, read off its routers by `scripts/rust-port/bun-routes.ts`.
const BUN_ROUTES: &str = include_str!("bun-routes.txt");

enum Shape {
    Exact(&'static str),
    /// One segment per `:name`, never an empty one.
    Pattern(Vec<&'static str>),
    Prefix(&'static str),
    Regex(regex::Regex),
}

struct BunRoute {
    /// `None`: the reader of the routers could not tell, so any.
    methods: Option<Vec<&'static str>>,
    shape: Shape,
}

impl BunRoute {
    /// A line of the list: `METHODS KIND VALUE`.
    fn read(line: &'static str) -> Option<Self> {
        let mut parts = line.splitn(3, ' ');
        let (methods, kind, value) = (parts.next()?, parts.next()?, parts.next()?);
        let shape = match kind {
            "exact" => Shape::Exact(value),
            "pattern" => Shape::Pattern(value.split('/').collect()),
            "prefix" => Shape::Prefix(value),
            "regex" => Shape::Regex(regex::Regex::new(value).ok()?),
            _ => return None,
        };
        Some(Self { methods: (methods != "ANY").then(|| methods.split('|').collect()), shape })
    }

    fn serves(&self, method: &str, path: &str) -> bool {
        self.methods.as_ref().is_none_or(|m| m.contains(&method))
            && match &self.shape {
                Shape::Exact(value) => *value == path,
                Shape::Prefix(value) => path.starts_with(value),
                Shape::Regex(value) => value.is_match(path),
                Shape::Pattern(segments) => {
                    let mut asked = path.split('/');
                    segments.iter().all(|s| asked.next().is_some_and(|a| if s.starts_with(':') { !a.is_empty() } else { *s == a })) && asked.next().is_none()
                }
            }
    }
}

fn bun_routes() -> &'static [BunRoute] {
    static ROUTES: std::sync::OnceLock<Vec<BunRoute>> = std::sync::OnceLock::new();
    ROUTES.get_or_init(|| BUN_ROUTES.lines().filter(|l| !l.starts_with('#')).filter_map(BunRoute::read).collect())
}

/// Would Bun answer this request? Its test routes only on a test server.
fn bun_serves(method: &Method, path: &str, e2e: bool) -> bool {
    // No route of Bun answers `OPTIONS`: outside the desktop shell the 404 is its answer.
    method != Method::OPTIONS && (e2e || !path.starts_with("/api/test/")) && bun_routes().iter().any(|r| r.serves(method.as_str(), path))
}

/// The internal calls between the two processes, and Bun's test routes.
const NOT_PORTED_UNDER: [&str; 2] = ["/api/test/", "/__"];

/// What nobody here answered.
async fn not_ported(request: Request) -> Response {
    let path = request.uri().path();
    let e2e = std::env::var("TOPICS_E2E").is_ok_and(|v| v == "1");
    if !bun_serves(request.method(), path, e2e) {
        return bun_not_found();
    }
    let line = format!("{} {path}", request.method());
    topics_server_app::say_not_ported(&line);
    if !NOT_PORTED_UNDER.iter().any(|p| path.starts_with(p)) {
        return bun_not_found();
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_line_of_the_list_is_read() {
        let lines = BUN_ROUTES.lines().filter(|l| !l.starts_with('#')).count();
        assert!(lines > 400, "{lines}");
        assert_eq!(bun_routes().len(), lines);
    }

    /// The three an agent made up on 28/12, which almost brought Bun back.
    #[test]
    fn an_address_bun_never_had_is_no_route() {
        for path in ["/api/topics/", "/api/chat/history", "/api/sessions/5f0c1d9a/messages"] {
            assert!(!bun_serves(&Method::GET, path, false), "{path}");
        }
        for (method, path) in [(Method::OPTIONS, "/api/topics"), (Method::PUT, "/api/topics"), (Method::GET, "/api/topics/a/b/c/d"), (Method::GET, "/__made-up")] {
            assert!(!bun_serves(&method, path, false), "{method} {path}");
        }
    }

    /// A real route no area claims, against the same server: the file the sentinel counts gets it.
    #[tokio::test]
    async fn a_route_of_bun_left_behind_is_said_to_the_sentinel_and_a_made_up_one_is_not() {
        use tower::ServiceExt;
        let home = std::env::temp_dir().join(format!("solo-left-behind-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("server-engine"), "rust").unwrap();
        // The only test of this binary that reads it.
        std::env::set_var("TOPICS_HOME", &home);
        let server: Router = Router::new().fallback(not_ported);
        for path in ["/api/topics/", "/api/chat/history", "/api/sessions/x/messages", "/api/topics", "/api/app-settings"] {
            let request = Request::get(path).body(axum::body::Body::empty()).unwrap();
            assert_eq!(server.clone().oneshot(request).await.unwrap().status(), StatusCode::NOT_FOUND, "{path}");
        }
        let said = std::fs::read_to_string(home.join("server-engine-not-ported.log")).unwrap();
        let said: Vec<&str> = said.lines().filter_map(|l| l.split_once(' ')).map(|l| l.1).collect();
        assert_eq!(said, ["GET /api/topics", "GET /api/app-settings"]);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_route_of_bun_is_one_in_every_shape() {
        for (method, path) in [
            (Method::GET, "/api/topics"),
            (Method::GET, "/api/topics/abc"),
            (Method::PATCH, "/api/auth/devices/d1"),
            (Method::DELETE, "/api/connections/c1/renew"),
            (Method::GET, "/__daemon/idle"),
        ] {
            assert!(bun_serves(&method, path, false), "{method} {path}");
        }
        let test_route = "/api/test/tasks/t1/landing";
        assert!(bun_serves(&Method::POST, test_route, true) && !bun_serves(&Method::POST, test_route, false));
    }
}
