//! The app socket (`/ws`) when this process is the whole server: who may open it,
//! the upgrade, and the channel `ctx.events.publish` posts on.
//!
//! The terminal, browser and voice sockets are not here.

use std::future::Future;
use std::net::IpAddr;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::extract::{ConnectInfo, State};
use axum::routing::{get, post};
use axum::Router;
use hyper::header::{HeaderMap, HeaderName, HeaderValue, ACCESS_CONTROL_ALLOW_ORIGIN, CONNECTION, CONTENT_TYPE, ORIGIN, SEC_WEBSOCKET_ACCEPT, SEC_WEBSOCKET_EXTENSIONS, SEC_WEBSOCKET_KEY, SEC_WEBSOCKET_PROTOCOL, SEC_WEBSOCKET_VERSION, UPGRADE, USER_AGENT, VARY};
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::Value;
use topics_server_core::rusqlite::params;
use topics_server_core::Ctx;
use topics_server_hub::local::{self, Admission, Grantee, LocalHub, Principals};
use topics_server_hub::wire;

use crate::channel::{Caller, Via};
use crate::gate::{Judged, Verdict};
use crate::proxy::plain;
use crate::App;

/// Where the frames of `publish` go, and the secret that lets one in.
static PUBLISH: OnceLock<(LocalHub, HeaderValue)> = OnceLock::new();

/// The largest record the front takes from Bun.
const PUBLISH_LIMIT: usize = 256 * 1024 * 1024;

/// Routes with their state applied.
pub fn router(app: &Arc<App>) -> Router {
    let Some(solo) = &app.solo else { return Router::new() };
    let hub = solo.services.get::<LocalHub>();
    let (_, secret) = app.proxy.channel();
    match HeaderValue::from_str(secret) {
        Ok(secret) => {
            let _ = PUBLISH.set(((*hub).clone(), secret));
        }
        Err(_) => eprintln!("[solo] the channel secret is no header value: events will not be delivered"),
    }
    Router::new().route("/ws", get(open)).route(OPEN_IN_APP_PATH, post(open_in_app)).with_state(app.clone())
}

/// `shared/desktop-handoff.ts`.
const OPEN_IN_APP_PATH: &str = "/api/tabs/open-in-app";
const BUNDLE_ID: &str = "io.armonia.topics.tauri";
/// Shorter than the page's own wait (2.5 s): past it the page has already booted in the browser.
const ACTIVATE_TIMEOUT: Duration = Duration::from_secs(2);

/// Loopback, or an address one of this machine's interfaces holds: only those can be bound.
fn is_this_machine(ip: IpAddr) -> bool {
    let ip = ip.to_canonical();
    ip.is_loopback() || (!ip.is_unspecified() && std::net::UdpSocket::bind((ip, 0)).is_ok())
}

/// Brings the running app to the front. `false` where there is no app to bring.
async fn activate_desktop_app() -> bool {
    if !cfg!(target_os = "macos") {
        return false;
    }
    let open = tokio::process::Command::new("open").args(["-b", BUNDLE_ID]).kill_on_drop(true).status();
    tokio::time::timeout(ACTIVATE_TIMEOUT, open).await.is_ok_and(|s| s.is_ok_and(|s| s.success()))
}

/// OSLINK-02: a Topics link clicked in the browser of this machine opens in the
/// desktop app. `{ opened: false }` means the browser keeps the page.
async fn open_in_app(State(app): State<Arc<App>>, ConnectInfo(caller): ConnectInfo<Caller>, body: axum::body::Bytes) -> Response<Body> {
    let hub = app.solo.as_ref().and_then(|s| s.services.find::<LocalHub>());
    let from_here = caller.via != Via::Tunnel && is_this_machine(caller.addr.ip());
    let shells = hub.as_ref().map_or(0, |h| h.desktop_shells());
    let send = |frame: &Value| {
        if let Some(hub) = &hub {
            hub.send_to_desktop_shells(frame);
        }
    };
    handoff(if from_here { shells } else { 0 }, &body, activate_desktop_app, send).await
}

/// `shells`: the desktop windows that may take it, none when the asker is elsewhere.
async fn handoff<F: Future<Output = bool>>(shells: usize, body: &[u8], activate: impl FnOnce() -> F, send: impl FnOnce(&Value)) -> Response<Body> {
    let json = |status: StatusCode, value: Value| {
        let mut res = Response::new(Body::from(value.to_string()));
        *res.status_mut() = status;
        res.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        res
    };
    let asked: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    let Some(path) = asked["path"].as_str().and_then(topics_server_app::canonical_tab_path) else {
        return json(StatusCode::BAD_REQUEST, serde_json::json!({ "error": "path must be a Topics permalink" }));
    };
    if shells == 0 || !activate().await {
        return json(StatusCode::OK, serde_json::json!({ "opened": false }));
    }
    send(&serde_json::json!({ "type": "open-tab", "path": path }));
    json(StatusCode::OK, serde_json::json!({ "opened": true }))
}

/// Equal, without saying by how long it takes where they differ.
fn same_secret(said: &[u8], secret: &[u8]) -> bool {
    said.len() == secret.len() && said.iter().zip(secret).fold(0u8, |diff, (a, b)| diff | (a ^ b)) == 0
}

/// Did this request come through the public door? The proxy forwards what no
/// route claims to the stand-in and stamps the secret on it, so the secret alone
/// would let anybody who reaches the port speak to every window. `Bun::call`
/// sets no `via`; the proxy always does, over whatever the caller sent.
fn forwarded(headers: &HeaderMap) -> bool {
    headers.contains_key(crate::channel::VIA)
}

/// `POST /__front/publish` of the stand-in: a frame for every window.
pub async fn publish(req: Request<Body>) -> Response<Body> {
    let Some((hub, secret)) = PUBLISH.get() else { return plain(StatusCode::SERVICE_UNAVAILABLE, "Service Unavailable") };
    let said = req.headers().get(crate::channel::SECRET).map(HeaderValue::as_bytes).unwrap_or_default();
    if forwarded(req.headers()) || !same_secret(said, secret.as_bytes()) {
        return plain(StatusCode::FORBIDDEN, "Forbidden");
    }
    let Ok(body) = axum::body::to_bytes(req.into_body(), PUBLISH_LIMIT).await else { return plain(StatusCode::PAYLOAD_TOO_LARGE, "Payload Too Large") };
    let Ok(frame) = serde_json::from_slice::<Value>(&body) else { return plain(StatusCode::BAD_REQUEST, "Bad Request") };
    hub.broadcast_to_all(frame);
    plain(StatusCode::OK, "OK")
}

/// The key of a request that is a WebSocket upgrade.
fn upgrade_key<B>(req: &Request<B>) -> Option<HeaderValue> {
    let is = |name: HeaderName, value: &str| req.headers().get(name).and_then(|v| v.to_str().ok()).is_some_and(|v| v.eq_ignore_ascii_case(value));
    if req.method() != Method::GET || !is(UPGRADE, "websocket") || !is(SEC_WEBSOCKET_VERSION, "13") {
        return None;
    }
    req.headers().get(SEC_WEBSOCKET_KEY).cloned()
}

fn every(headers: &HeaderMap, name: HeaderName) -> String {
    headers.get_all(name).iter().filter_map(|v| v.to_str().ok()).collect::<Vec<_>>().join(",")
}

/// The principals the gate put in its verdict.
fn principals(value: &Value) -> Option<Principals> {
    Some(Principals {
        list: value["principals"].as_array()?.iter().filter_map(|p| Some(Grantee { kind: p["kind"].as_str()?.to_string(), id: p["id"].as_str()?.to_string() })).collect(),
        confined: value["confined"].as_bool() != Some(false),
        rev: value["rev"].as_f64().unwrap_or(-1.0),
    })
}

/// What the gate leaves to the one who writes the database (`applyFrontVerdict`):
/// a device seen again, a credential that is a node's from now on.
pub(crate) async fn apply_effects(ctx: &Ctx, verdict: &Value) {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    for (key, sql) in [
        ("touch", "UPDATE devices SET last_seen_at = ?1 WHERE id = ?2"),
        ("markNode", "INSERT OR IGNORE INTO node_devices (device_id, machine_id, created_at, origin) VALUES (?2, NULL, ?1, 'learned')"),
    ] {
        let Some(device) = verdict[key].as_str().map(str::to_string) else { continue };
        // Best effort, as Bun's `bestEffortWrite`.
        if let Err(error) = ctx.db.write(move |db| db.execute(sql, params![now, device])).await {
            eprintln!("[solo] {key} not written: {error}");
        }
    }
}

/// The refusal of the gate, as `server/routes/access-gate.ts` sends it.
fn refused(refusal: &Value, origin: Option<&HeaderValue>) -> Response<Body> {
    let status = refusal["status"].as_u64().and_then(|s| u16::try_from(s).ok()).and_then(|s| StatusCode::from_u16(s).ok()).unwrap_or(StatusCode::FORBIDDEN);
    let body = serde_json::json!({ "error": refusal["error"], "code": refusal["code"] }).to_string();
    let mut res = Response::new(Body::from(body));
    *res.status_mut() = status;
    res.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    if let Some(origin) = origin.filter(|o| o.to_str().is_ok_and(is_desktop_shell)) {
        res.headers_mut().insert(ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
        res.headers_mut().insert(VARY, HeaderValue::from_static("Origin"));
    }
    res
}

fn is_desktop_shell(origin: &str) -> bool {
    ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"].contains(&origin)
}

async fn open(State(app): State<Arc<App>>, mut req: Request<Body>) -> Response<Body> {
    // The gate judged this request. Without its word nobody gets in.
    let (Some(solo), Some(judged), Some(verdict)) = (&app.solo, req.extensions().get::<Judged>().cloned(), req.extensions().get::<Verdict>().cloned()) else {
        return plain(StatusCode::FORBIDDEN, "Forbidden");
    };
    let Some(verdict) = verdict.0.to_str().ok().and_then(|v| serde_json::from_str::<Value>(v).ok()) else { return plain(StatusCode::FORBIDDEN, "Forbidden") };
    apply_effects(&solo.ctx, &verdict).await;
    if !verdict["refusal"].is_null() {
        return refused(&verdict["refusal"], req.headers().get(ORIGIN));
    }
    let Some(key) = upgrade_key(&req) else { return plain(StatusCode::BAD_REQUEST, "WebSocket upgrade failed") };
    let Some(hub) = solo.services.find::<LocalHub>() else { return plain(StatusCode::NOT_IMPLEMENTED, "Not Implemented") };

    // As Bun stamps a socket: the principals only for a paired device.
    let device_id = judged.caller.device.clone();
    let principals = device_id.as_ref().and_then(|_| principals(&verdict["identity"]["principal"]));
    let deflate = wire::accepts_deflate(&every(req.headers(), SEC_WEBSOCKET_EXTENSIONS));
    let admission = Admission {
        device_id,
        principals,
        // `isRemotePeer`: the address alone; a tunnel arrives on loopback.
        remote: !judged.caller.is_loopback(),
        desktop_shell: judged.caller.is_loopback()
            && !req.extensions().get::<ConnectInfo<Caller>>().is_some_and(|c| c.0.via == Via::Tunnel)
            && req.headers().get(ORIGIN).and_then(|v| v.to_str().ok()).is_some_and(is_desktop_shell),
        webkit: req.headers().get(USER_AGENT).and_then(|v| v.to_str().ok()).is_some_and(local::inflates_fragments_badly),
        deflate,
    };

    let protocol = every(req.headers(), SEC_WEBSOCKET_PROTOCOL);
    let upgrade = hyper::upgrade::on(&mut req);
    let hub = (*hub).clone();
    // Counted before the answer leaves: another window may speak as soon as this one hears it.
    let Some(admitted) = hub.admit(admission) else { return plain(StatusCode::SERVICE_UNAVAILABLE, "Service Unavailable") };
    tokio::spawn(async move {
        if let Ok(upgraded) = upgrade.await {
            hub.serve_admitted(TokioIo::new(upgraded), admitted).await;
        }
    });

    let mut res = Response::new(Body::empty());
    *res.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
    let headers = res.headers_mut();
    headers.insert(UPGRADE, HeaderValue::from_static("websocket"));
    headers.insert(CONNECTION, HeaderValue::from_static("Upgrade"));
    if let Ok(accept) = HeaderValue::from_str(&wire::accept_key(key.as_bytes())) {
        headers.insert(SEC_WEBSOCKET_ACCEPT, accept);
    }
    if deflate {
        headers.insert(SEC_WEBSOCKET_EXTENSIONS, HeaderValue::from_static(wire::EXTENSION_RESPONSE));
    }
    // Bun echoes the first protocol offered.
    if let Some(first) = protocol.split(',').next().map(str::trim).filter(|p| !p.is_empty()).and_then(|p| HeaderValue::from_str(p).ok()) {
        headers.insert(SEC_WEBSOCKET_PROTOCOL, first);
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wrong_or_missing_secret_is_not_the_secret() {
        assert!(same_secret(b"abc", b"abc"));
        assert!(!same_secret(b"abd", b"abc"));
        assert!(!same_secret(b"", b"abc"));
    }

    #[test]
    fn what_the_proxy_forwards_is_not_a_publish_of_ours() {
        let mut headers = HeaderMap::new();
        headers.insert(crate::channel::SECRET, HeaderValue::from_static("s"));
        assert!(!forwarded(&headers));
        let caller = Caller { addr: "192.168.1.9:1".parse().unwrap(), via: Via::Main, tls: false };
        crate::channel::stamp(&mut headers, caller, &HeaderValue::from_static("s"));
        assert!(forwarded(&headers));
    }

    #[test]
    fn a_verdict_without_a_clear_word_keeps_the_device_confined() {
        let p = principals(&serde_json::json!({ "principals": [{ "kind": "device", "id": "d" }], "rev": 3 })).unwrap();
        assert!(p.confined && p.list.len() == 1 && p.rev == 3.0);
        assert!(principals(&Value::Null).is_none());
    }

    async fn said(res: Response<Body>) -> (u16, Value) {
        let status = res.status().as_u16();
        let body = axum::body::to_bytes(res.into_body(), 1 << 20).await.unwrap();
        (status, serde_json::from_slice(&body).unwrap())
    }

    /// `desktop-handoff.test.ts`: a permalink opens in the app only from this machine,
    /// with a desktop window connected and an app that comes forward.
    #[tokio::test]
    async fn a_permalink_is_handed_to_the_desktop_window_of_this_machine_only() {
        assert!(is_this_machine("127.0.0.1".parse().unwrap()) && is_this_machine("::ffff:127.0.0.1".parse().unwrap()));
        assert!(!is_this_machine("203.0.113.9".parse().unwrap()) && !is_this_machine("0.0.0.0".parse().unwrap()));
        let link = br#"{"path":"/task/t-42"}"#;
        let yes = || async { true };
        let sent = std::sync::Mutex::new(Vec::new());
        let send = |frame: &Value| sent.lock().unwrap().push(frame.clone());
        let closed = (200, serde_json::json!({ "opened": false }));
        assert_eq!(said(handoff(1, br#"{"path":"https://elsewhere/x"}"#, yes, send).await).await.0, 400);
        assert_eq!(said(handoff(0, link, yes, send).await).await, closed, "no window, or another machine");
        assert_eq!(said(handoff(1, link, || async { false }, send).await).await, closed, "no app to bring");
        assert!(sent.lock().unwrap().is_empty());
        assert_eq!(said(handoff(1, link, yes, send).await).await, (200, serde_json::json!({ "opened": true })));
        assert_eq!(*sent.lock().unwrap(), [serde_json::json!({ "type": "open-tab", "path": "/tab/task/t-42" })]);
    }
}
