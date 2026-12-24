//! Slice S7, usage and dashboards (`native/server-usage`). Off by default:
//! `TOPICS_RUST_USAGE=1` switches it on, and only with the access gate on.
//!
//! Temporary glue: it becomes an `impl Slice` of `native/server-core` when that
//! crate is there. Whatever it cannot answer as Bun would goes to Bun.

use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::{to_bytes, Body};
use axum::extract::{ConnectInfo, State};
use axum::routing::get;
use axum::Router;
use hyper::header::{HeaderValue, ACCEPT_ENCODING, CACHE_CONTROL, CONTENT_TYPE, ORIGIN, VARY};
use hyper::{HeaderMap, Method, Request, Response, StatusCode};
use serde_json::Value;
use topics_gate::rusqlite::Connection;
use topics_server_usage::{Env, Reply, Route, Usage};

use crate::channel::Caller;
use crate::gate::Verdict;
use crate::App;

/// Under one packet Bun does not compress (`server/lib/compress-json.ts`).
const MIN_COMPRESS_BYTES: usize = 1400;
/// The origins of the desktop shell (`server/lib/auth-gate.ts`).
const DESKTOP_ORIGINS: [&str; 3] = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"];
/// A request between two servers: the primary role of Bun judges it.
const PRIMARY_HEADERS: [&str; 3] = ["x-topics-primary-epoch", "x-topics-machine-id", "x-topics-primary-machine"];

struct Shared {
    app: Arc<App>,
    usage: Usage,
    /// Read-only connections, by database file.
    idle: Mutex<Vec<(String, Connection)>>,
}

pub fn router(app: &Arc<App>) -> Router<Arc<App>> {
    let routes = Router::new();
    let on = std::env::var("TOPICS_RUST_USAGE").is_ok_and(|v| v == "1");
    if !on || app.gate.is_none() {
        return routes;
    }
    eprintln!("[front] the usage slice answers here");
    let shared = Arc::new(Shared { app: app.clone(), usage: Usage::default(), idle: Mutex::default() });
    let handler = move |State(_): State<Arc<App>>, ConnectInfo(caller): ConnectInfo<Caller>, req: Request<Body>| handle(shared.clone(), caller, req);
    [
        "/api/activity/log",
        "/api/dashboard/kpis",
        "/api/dashboard/timeseries",
        "/api/usage/card-actions",
        "/api/usage/projects",
        "/api/usage/people",
        "/api/usage/people/{*rest}",
        "/api/system/agents",
        "/api/version",
    ]
    .into_iter()
    .fold(routes, |routes, path| routes.route(path, get(handler.clone())))
}

/// The database the gate judged on, when the request is one to answer here:
/// accepted, with nothing for Bun to write first.
fn database(req: &Request<Body>) -> Option<String> {
    let Verdict(header) = req.extensions().get::<Verdict>()?;
    let verdict: Value = serde_json::from_slice(header.as_bytes()).ok()?;
    let plain = ["refusal", "touch", "markNode"].iter().all(|k| verdict[*k].is_null());
    let between_servers = PRIMARY_HEADERS.iter().any(|h| req.headers().contains_key(*h));
    (plain && !between_servers).then(|| verdict["db"].as_str().map(String::from)).flatten()
}

/// Whether Bun would compress this answer: the front has no encoder of its own.
fn compressed_by_bun(headers: &HeaderMap, caller: Caller, bytes: usize) -> bool {
    if bytes < MIN_COMPRESS_BYTES || caller.addr.ip().to_canonical().is_loopback() {
        return false;
    }
    let accepted = headers.get(ACCEPT_ENCODING).and_then(|v| v.to_str().ok()).unwrap_or("");
    accepted.split(',').any(|part| {
        let mut params = part.split(';');
        let token = params.next().unwrap_or("").trim().to_ascii_lowercase();
        let refused = params.any(|p| p.trim().strip_prefix("q=").is_some_and(|q| q.parse::<f64>().map_or(true, |q| q <= 0.0)));
        matches!(token.as_str(), "br" | "gzip" | "*") && !refused
    })
}

/// The models Bun has seen run without a price: only its memory knows them.
async fn unpriced_models(shared: &Shared, caller: Caller, headers: &HeaderMap) -> Vec<String> {
    let mut ask = Request::new(Body::empty());
    *ask.uri_mut() = hyper::Uri::from_static("/api/system/status");
    *ask.headers_mut() = headers.clone();
    ask.headers_mut().remove(ACCEPT_ENCODING);
    let res = shared.app.proxy.forward(ask, caller).await;
    let body = to_bytes(res.into_body(), 4 << 20).await.unwrap_or_default();
    let status: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    status["server"]["unpricedModels"].as_array().into_iter().flatten().filter_map(|m| m.as_str().map(String::from)).collect()
}

fn answer(shared: &Shared, route: &Route, query: &str, db_path: String, unpriced: &[String]) -> Option<Reply> {
    let kept = {
        let mut idle = shared.idle.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        idle.iter().position(|(path, _)| *path == db_path).map(|at| idle.swap_remove(at).1)
    };
    let db = match kept {
        Some(db) => db,
        None => topics_gate::open_read_only(db_path.as_ref()).map_err(|e| eprintln!("[usage] cannot open the database: {e}")).ok()?,
    };
    let home = std::env::home_dir()?;
    let env = Env {
        db: &db,
        home: &home,
        root: &shared.app.config.root,
        var: &|name| std::env::var(name).ok(),
        now_ms: SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0),
    };
    let reply = shared.usage.answer(route, query, &env, unpriced);
    shared.idle.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push((db_path, db));
    Some(reply)
}

async fn handle(shared: Arc<Shared>, caller: Caller, req: Request<Body>) -> Response<Body> {
    let route = Route::of(req.method().as_str(), req.uri().path()).filter(|_| req.method() == Method::GET);
    let (Some(route), Some(db_path)) = (route, database(&req)) else { return shared.app.proxy.forward(req, caller).await };
    let query = req.uri().query().unwrap_or("").to_string();

    if route == Route::CardActions && shared.usage.first_card_read() {
        let res = shared.app.proxy.forward(req, caller).await;
        if !res.status().is_success() {
            shared.usage.card_read_failed();
        }
        return res;
    }
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    let unpriced = if route == Route::ProjectUsage && shared.usage.needs_unpriced(&query, now) {
        unpriced_models(&shared, caller, req.headers()).await
    } else {
        Vec::new()
    };
    let job = {
        let shared = shared.clone();
        // Reads files and waits on SQLite: off the threads that move bytes.
        tokio::task::spawn_blocking(move || answer(&shared, &route, &query, db_path, &unpriced))
    };
    let Ok(Some(reply)) = job.await else { return shared.app.proxy.forward(req, caller).await };

    let body = reply.body.to_string();
    if compressed_by_bun(req.headers(), caller, body.len()) {
        return shared.app.proxy.forward(req, caller).await;
    }
    let mut res = Response::new(Body::from(body));
    *res.status_mut() = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    res.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    if reply.no_store {
        res.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    let origin = req.headers().get(ORIGIN).filter(|o| DESKTOP_ORIGINS.iter().any(|d| o.as_bytes() == d.as_bytes()));
    if let Some(origin) = origin {
        res.headers_mut().insert("access-control-allow-origin", origin.clone());
        res.headers_mut().insert(VARY, HeaderValue::from_static("Origin"));
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(accept: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(ACCEPT_ENCODING, HeaderValue::from_str(accept).unwrap());
        headers
    }

    #[test]
    fn a_large_answer_for_the_network_is_left_to_bun() {
        let at = |addr: &str| Caller { addr: addr.parse().unwrap(), via: crate::channel::Via::Main, tls: false };
        assert!(compressed_by_bun(&asked("gzip, br"), at("192.168.1.9:1"), 2000));
        assert!(!compressed_by_bun(&asked("gzip, br"), at("[::ffff:127.0.0.1]:1"), 2000));
        assert!(!compressed_by_bun(&asked("gzip;q=0"), at("192.168.1.9:1"), 2000));
        assert!(!compressed_by_bun(&asked("br"), at("192.168.1.9:1"), 100));
    }

    #[test]
    fn only_a_plain_verdict_is_answered_here() {
        let with = |json: &str, header: Option<&str>| {
            let mut req = Request::new(Body::empty());
            req.extensions_mut().insert(Verdict(HeaderValue::from_str(json).unwrap()));
            if let Some(name) = header {
                req.headers_mut().insert(hyper::header::HeaderName::from_bytes(name.as_bytes()).unwrap(), HeaderValue::from_static("1"));
            }
            database(&req)
        };
        assert_eq!(with(r#"{"db":"d","refusal":null,"touch":null,"markNode":null}"#, None).as_deref(), Some("d"));
        assert_eq!(with(r#"{"db":"d","refusal":{"status":403},"touch":null,"markNode":null}"#, None), None);
        assert_eq!(with(r#"{"db":"d","refusal":null,"touch":"device","markNode":null}"#, None), None);
        assert_eq!(with(r#"{"db":"d","refusal":null,"touch":null,"markNode":null}"#, Some("x-topics-primary-epoch")), None);
    }
}
