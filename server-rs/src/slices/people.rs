//! Where `native/server-people` is plugged in (access, people and profile, part
//! of slice S6). Off by default: the `rustPeopleEnabled` setting, or
//! `TOPICS_RUST_PEOPLE=1|0`, read once. It answers only behind the access gate:
//! the gate's verdict says which database, and who is asking.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::extract::{ConnectInfo, State};
use axum::routing::any;
use axum::Router;
use hyper::header::{HeaderValue, ACCEPT_ENCODING, CACHE_CONTROL, CONTENT_TYPE, COOKIE, ORIGIN, VARY};
use hyper::http::request::Parts;
use hyper::{Method, Request, Response, StatusCode};
use serde_json::Value;
use topics_gate::rusqlite::{Connection, OpenFlags};
use topics_server_people as people;

use crate::channel::{Caller, Via};
use crate::gate::Verdict;
use crate::proxy::plain;
use crate::App;

/// Every path with a route of this slice; a method it does not answer goes to Bun.
const PATHS: &[&str] = &[
    "/api/auth/session",
    "/api/auth/subjects",
    "/api/auth/me",
    "/api/auth/orgs",
    "/api/auth/orgs/{org}/members",
    "/api/auth/share-links",
    "/api/auth/shares",
    "/api/auth/account",
    "/api/friendships",
    "/api/people",
    "/api/people/{id}",
    "/api/people/{id}/friend",
    "/api/people/{id}/friend/accept",
    "/api/people/{id}/friend/decline",
    "/api/people/{id}/follow",
    "/api/people/{id}/followers",
    "/api/people/{id}/following",
    "/api/people/{id}/privacy",
    "/api/profile/owner",
    "/api/profile/stats",
    "/api/profile/banner.svg",
];

/// From this size on Bun compresses JSON for whoever is not on this computer.
const COMPRESSED_BY_BUN: usize = 1400;

pub fn router() -> Router<Arc<App>> {
    PATHS.iter().fold(Router::new(), |router, path| router.route(path, any(handle)))
}

/// What the verdict of the gate says, when this server may answer.
struct Judged {
    db: String,
    device_id: Option<String>,
}

/// `None` when the gate is off, when it refused, or when Bun has something of the
/// decision to write before routing: all of those are Bun's to answer.
fn judged(req: &Parts) -> Option<Judged> {
    let Verdict(header) = req.extensions.get::<Verdict>()?;
    let verdict: Value = serde_json::from_slice(header.as_bytes()).ok()?;
    let owed = ["refusal", "touch", "markNode"].iter().any(|key| !verdict[*key].is_null());
    (!owed).then(|| Some(Judged { db: verdict["db"].as_str()?.to_string(), device_id: verdict["identity"]["deviceId"].as_str().map(str::to_string) }))?
}

fn open(path: &str, writable: bool) -> Option<Arc<Mutex<Connection>>> {
    type Open = Mutex<HashMap<(String, bool), Arc<Mutex<Connection>>>>;
    static OPEN: OnceLock<Open> = OnceLock::new();
    let mut open = OPEN.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(db) = open.get(&(path.to_string(), writable)) {
        return Some(db.clone());
    }
    let db = if writable {
        // Never creates a file; the pragmas are the ones Bun writes with.
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX).ok()?;
        db.busy_timeout(std::time::Duration::from_secs(10)).ok()?;
        db.execute_batch("PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;").ok()?;
        db
    } else {
        topics_gate::open_read_only(path.as_ref()).ok()?
    };
    let db = Arc::new(Mutex::new(db));
    open.insert((path.to_string(), writable), db.clone());
    Some(db)
}

fn enabled(db: &Connection) -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| {
        let on = match std::env::var("TOPICS_RUST_PEOPLE").ok().as_deref() {
            Some("1") => true,
            Some("0") => false,
            _ => db
                .query_row("SELECT value FROM ui_state WHERE key = 'settings'", [], |row| row.get::<_, String>(0))
                .ok()
                .and_then(|row| serde_json::from_str::<Value>(&row).ok())
                .is_some_and(|settings| settings["rustPeopleEnabled"].as_bool() == Some(true)),
        };
        if on {
            eprintln!("[front] access, people and profile are answered here");
        }
        on
    })
}

/// Bun also reads the `.env` files of the checkout; a front that started Bun did not.
fn environment_is_partial(app: &App) -> bool {
    app.config.upstream_port.is_none()
        && [".env", ".env.local", ".env.production", ".env.production.local"].iter().any(|name| app.config.root.join(name).exists())
}

async fn handle(State(app): State<Arc<App>>, ConnectInfo(caller): ConnectInfo<Caller>, req: Request<Body>) -> Response<Body> {
    // Only the head is read, and the body is not `Sync`: the two travel apart.
    let (head, body) = req.into_parts();
    match answer(&app, caller, &head).await {
        Some(response) => response,
        None => app.proxy.forward(Request::from_parts(head, body), caller).await,
    }
}

/// `None`: forward to Bun.
async fn answer(app: &App, caller: Caller, req: &Parts) -> Option<Response<Body>> {
    if !matches!(req.method, Method::GET | Method::POST | Method::PATCH | Method::DELETE) {
        return None;
    }
    let judged = judged(req)?;
    let path = req.uri.path().to_string();
    if path == "/api/auth/account" && environment_is_partial(app) {
        return None;
    }
    let method = req.method.as_str().to_string();
    let query = req.uri.query().map(str::to_string);
    let header = |name| req.headers.get(name).map(|v: &HeaderValue| String::from_utf8_lossy(v.as_bytes()).into_owned());
    let cookie = header(COOKIE);
    let ip = caller.addr.ip();
    let loopback = caller.via == Via::Main && ip.to_canonical().is_loopback();
    let remote = !ip.to_canonical().is_loopback();
    let compresses = remote && header(ACCEPT_ENCODING).is_some_and(|a| a.contains("br") || a.contains("gzip") || a.contains('*'));
    let writes = people::writes(&method, &path);
    // SQLite waits on a busy database: off the threads that move bytes.
    let outcome = tokio::task::spawn_blocking(move || {
        let reader = open(&judged.db, false)?;
        if !enabled(&reader.lock().unwrap_or_else(|poisoned| poisoned.into_inner())) {
            return None;
        }
        let db = if writes { open(&judged.db, true)? } else { reader };
        let db = db.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let env = people::Env {
            account_url: std::env::var("TOPICS_ACCOUNT_URL").ok(),
            now_ms: SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0),
        };
        let request = people::Request {
            method: &method,
            path: &path,
            query: query.as_deref(),
            device_id: judged.device_id.as_deref(),
            loopback,
            cookie: cookie.as_deref(),
        };
        Some(people::handle(&db, &env, &request))
    })
    .await;
    let reply = match outcome {
        Ok(Some(people::Outcome::Answer(reply))) => reply,
        Ok(_) => return None,
        // A write may have happened: the request is not sent a second time.
        Err(error) => {
            eprintln!("[front] people: {error}");
            return Some(plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error"));
        }
    };
    let bytes = reply.bytes();
    // Only a read can weigh this much: Bun answers it again, compressed.
    if compresses && !writes && bytes.len() >= COMPRESSED_BY_BUN && reply.content_type() == "application/json" {
        return None;
    }
    let mut res = Response::new(Body::from(bytes));
    *res.status_mut() = StatusCode::from_u16(reply.status).ok()?;
    let headers = res.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(reply.content_type()));
    if let Some(cache) = reply.cache_control {
        headers.insert(CACHE_CONTROL, HeaderValue::from_static(cache));
    }
    // `applyDesktopCors` of Bun.
    let shell = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"];
    if let Some(origin) = req.headers.get(ORIGIN).filter(|o| shell.iter().any(|s| o.as_bytes() == s.as_bytes())) {
        headers.insert("access-control-allow-origin", origin.clone());
        headers.insert(VARY, HeaderValue::from_static("Origin"));
    }
    Some(res)
}
