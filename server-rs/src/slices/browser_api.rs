//! Slice S10, the browser pane routes (`native/server-browser-api`). Off unless
//! `TOPICS_RUST_BROWSER=1`, and only behind the access gate.
//!
//! Only the routes without live state are answered here: contexts, panes and
//! viewers live in Bun while it owns `/ws/browser`.

use std::sync::{Arc, LazyLock};

use axum::body::Body;
use axum::extract::{ConnectInfo, State};
use axum::routing::any;
use axum::Router;
use hyper::header::{HeaderName, HeaderValue, ACCEPT_ENCODING, CONTENT_TYPE, ORIGIN, VARY};
use hyper::{Request, Response, StatusCode};
use serde_json::Value;
use topics_server_browser_api::{slice, stateless, FramingProbe, Reply};

use crate::channel::Caller;
use crate::gate::Verdict;
use crate::proxy::plain;
use crate::App;

static PROBE: LazyLock<FramingProbe> = LazyLock::new(FramingProbe::default);
/// `maxRequestBodySize` of Bun.
const MAX_BODY: usize = 256 * 1024 * 1024;
/// `MIN_COMPRESS_BYTES` of `server/lib/compress-json.ts`.
const MIN_COMPRESS: usize = 1400;
const DESKTOP_ORIGINS: [&str; 3] = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"];

pub fn router() -> Router<Arc<App>> {
    if !slice::enabled() {
        return Router::new();
    }
    eprintln!("[front] slice {} answers here", slice::ID);
    slice::PATHS.iter().fold(Router::new(), |router, path| router.route(path, any(answer)))
}

/// The database path of a verdict that lets the owner through with nothing left
/// for Bun to do. Anything else is Bun's to decide and to write.
fn owner_database(req: &Request<Body>) -> Option<String> {
    let Verdict(value) = req.extensions().get::<Verdict>()?;
    let verdict: Value = serde_json::from_slice(value.as_bytes()).ok()?;
    let plain = verdict["refusal"].is_null() && verdict["touch"].is_null() && verdict["markNode"].is_null();
    (plain && verdict["identity"]["role"] == "owner").then(|| verdict["db"].as_str().map(str::to_string))?
}

async fn answer(State(app): State<Arc<App>>, ConnectInfo(caller): ConnectInfo<Caller>, req: Request<Body>) -> Response<Body> {
    let query: Vec<(String, String)> = url::form_urlencoded::parse(req.uri().query().unwrap_or("").as_bytes()).into_owned().collect();
    let db_path = match owner_database(&req) {
        Some(path) if app.gate.is_some() && slice::claims(req.method().as_str(), req.uri().path(), &query) => path,
        _ => return app.proxy.forward(req, caller).await,
    };
    let database = topics_gate::open_read_only(db_path.as_ref()).ok();
    if database.is_none() {
        return app.proxy.forward(req, caller).await;
    }
    let database = std::sync::Mutex::new(database);

    let (parts, body) = req.into_parts();
    let Ok(body) = axum::body::to_bytes(body, MAX_BODY).await else { return plain(StatusCode::PAYLOAD_TOO_LARGE, "Payload Too Large") };
    let request = topics_server_browser_api::Request {
        method: parts.method.as_str().to_string(),
        path: parts.uri.path().to_string(),
        query,
        content_type: parts.headers.get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(str::to_string),
        body: body.to_vec(),
    };
    let read = |run: &mut dyn FnMut(&topics_gate::rusqlite::Connection)| {
        // SQLite waits on a busy database: off the threads that move bytes.
        tokio::task::block_in_place(|| {
            if let Some(connection) = database.lock().unwrap_or_else(|p| p.into_inner()).as_ref() {
                run(connection);
            }
        });
    };
    let Some(reply) = stateless(&request, &PROBE, &read).await else { return plain(StatusCode::NOT_FOUND, "Not Found") };

    // Bun compresses large JSON for a remote caller, and every such route is a plain read: let it.
    if !caller.addr.ip().to_canonical().is_loopback() && reply.body.len() >= MIN_COMPRESS && parts.method == hyper::Method::GET
        && reply.headers.iter().any(|(k, v)| *k == "content-type" && v == "application/json") && parts.headers.contains_key(ACCEPT_ENCODING)
    {
        return app.proxy.forward(Request::from_parts(parts, Body::empty()), caller).await;
    }
    respond(reply, parts.headers.get(ORIGIN))
}

fn respond(reply: Reply, origin: Option<&HeaderValue>) -> Response<Body> {
    let mut response = Response::new(Body::from(reply.body));
    *response.status_mut() = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let headers = response.headers_mut();
    for (name, value) in reply.headers {
        if let Ok(value) = HeaderValue::from_str(&value) {
            headers.insert(HeaderName::from_static(name), value);
        }
    }
    // `applyDesktopCors`.
    if let Some(origin) = origin.filter(|o| DESKTOP_ORIGINS.iter().any(|d| o.as_bytes() == d.as_bytes())) {
        headers.insert("access-control-allow-origin", origin.clone());
        headers.insert(VARY, HeaderValue::from_static("Origin"));
    }
    response
}
