//! Settings, notifications, calendar and views (`native/server-prefs`), mounted.
//! Off unless `TOPICS_RUST_PREFS=1`, and it answers only what the access gate let
//! through as this computer's owner: everything else is Bun's, as without it.

use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::{ConnectInfo, State};
use axum::routing::any;
use axum::Router;
use hyper::header::{HeaderValue, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, HOST, ORIGIN, VARY};
use hyper::{Request, Response, StatusCode};
use serde_json::Value;
use topics_server_prefs::{calendar, js, slice};

use crate::channel::Caller;
use crate::gate::Verdict;
use crate::App;

/// The desktop shell reads answers from another origin (`server/lib/auth-gate.ts`).
const DESKTOP_ORIGINS: [&str; 3] = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"];

fn enabled() -> bool {
    std::env::var("TOPICS_RUST_PREFS").is_ok_and(|v| v == "1")
}

pub fn router(app: Arc<App>) -> Router<Arc<App>> {
    if !enabled() {
        return Router::new();
    }
    if app.gate.is_none() {
        eprintln!("[front] the settings slice waits for the access gate: Bun keeps those routes");
        return Router::new();
    }
    eprintln!("[front] settings, notifications, calendar and views are answered here");
    slice::PATHS.iter().fold(Router::new(), |router, path| router.route(path, any(handle)))
}

fn dir(name: &str) -> Option<PathBuf> {
    std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from)
}

/// The database the gate decided on, when its verdict is the plain owner of this
/// computer: nothing to refuse, nothing for Bun to write or add.
fn database(req: &Request<Body>) -> Option<PathBuf> {
    let Verdict(header) = req.extensions().get()?;
    let verdict: Value = serde_json::from_str(header.to_str().ok()?).ok()?;
    let identity = verdict.get("identity")?;
    let plain = identity.get("role")? == "owner"
        && identity.get("deviceId")?.is_null()
        && identity.get("delegatedAuthorizationId").is_none()
        && ["refusal", "touch", "markNode"].iter().all(|k| verdict.get(k).is_none_or(|v| v.is_null() || v == &Value::Bool(false)));
    plain.then(|| verdict.get("db")?.as_str().map(PathBuf::from)).flatten()
}

async fn handle(State(app): State<Arc<App>>, ConnectInfo(caller): ConnectInfo<Caller>, req: Request<Body>) -> Response<Body> {
    let claimed = slice::route(req.method().as_str(), req.uri().path());
    let (Some(route), Some(db_path)) = (claimed, database(&req)) else { return app.proxy.forward(req, caller).await };
    let Some(home) = dir("HOME").or_else(|| dir("USERPROFILE")) else { return app.proxy.forward(req, caller).await };
    let app_data_dir = dir("APP_DATA_DIR").or_else(|| dir("TOPICS_HOME")).unwrap_or_else(|| home.join(".topics"));
    let env = slice::Env { db_path, app_data_dir, home };

    let (parts, body) = req.into_parts();
    let header = |name| parts.headers.get(name).and_then(|v: &HeaderValue| v.to_str().ok()).map(str::to_string);
    let method = parts.method.as_str().to_string();
    let path = parts.uri.path().to_string();
    let query = parts.uri.query().map(str::to_string);
    let host = header(HOST);
    let origin = header(ORIGIN);
    let client_id = parts.headers.get("x-client-id").map(|v| v.as_bytes().to_vec());
    let content_length = parts.headers.get(CONTENT_LENGTH).and_then(|v| v.to_str().ok()?.parse().ok());
    let request = slice::Request { method: &method, path: &path, query: query.as_deref(), host: host.as_deref(), tls: caller.tls, client_id: client_id.as_deref(), content_length };

    let (read, rest) = match slice::body_rule(&route, &request) {
        slice::BodyRule::None => (bytes::Bytes::new(), Some(body)),
        slice::BodyRule::Refused(reply) => return send(reply, origin.as_deref()),
        slice::BodyRule::Forward => return app.proxy.forward(Request::from_parts(parts, body), caller).await,
        slice::BodyRule::Read(cap) => match axum::body::to_bytes(body, cap).await {
            Ok(bytes) => (bytes, None),
            Err(_) => return send(slice::too_long(&route), origin.as_deref()),
        },
    };

    // SQLite and the disk wait: off the threads that move bytes.
    let answered = {
        let (method, path, query, host, client_id, read) = (method.clone(), path.clone(), query.clone(), host.clone(), client_id.clone(), read.clone());
        let tls = caller.tls;
        tokio::task::spawn_blocking(move || {
            let request = slice::Request { method: &method, path: &path, query: query.as_deref(), host: host.as_deref(), tls, client_id: client_id.as_deref(), content_length };
            slice::answer(&env, &route, &request, &read)
        })
        .await
    };
    let reply = match answered {
        Ok(slice::Answer::Reply(reply)) => Some(reply),
        Ok(slice::Answer::Agenda(config, force)) => calendar::agenda(config, force, js::now_ms()).await.map(|v| slice::Reply::json(200, &v)),
        Ok(slice::Answer::Probe { url, time_zone }) => calendar::probe(&url, time_zone.as_deref(), js::now_ms()).await.map(|v| slice::Reply::json(200, &v)),
        Ok(slice::Answer::Forward) => None,
        Err(error) => {
            eprintln!("[front] {method} {path}: the slice stopped: {error}");
            None
        }
    };
    match reply {
        Some(reply) => send(reply, origin.as_deref()),
        None => {
            // What was read is sent on as it came.
            let body = rest.unwrap_or_else(|| Body::from(read));
            app.proxy.forward(Request::from_parts(parts, body), caller).await
        }
    }
}

fn send(reply: slice::Reply, origin: Option<&str>) -> Response<Body> {
    let json = reply.json.is_some();
    let mut res = Response::new(reply.json.map(Body::from).unwrap_or_default());
    *res.status_mut() = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    if json {
        res.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        res.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    if let Some(origin) = origin.filter(|o| DESKTOP_ORIGINS.contains(o)).and_then(|o| HeaderValue::from_str(o).ok()) {
        res.headers_mut().insert("access-control-allow-origin", origin);
        res.headers_mut().insert(VARY, HeaderValue::from_static("Origin"));
    }
    res
}
