//! The app socket (`/ws`) when this process is the whole server: who may open it,
//! the upgrade, and the channel `ctx.events.publish` posts on.
//!
//! The terminal, browser and voice sockets are not here.

use std::sync::{Arc, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::extract::State;
use axum::routing::get;
use axum::Router;
use hyper::header::{HeaderMap, HeaderName, HeaderValue, ACCESS_CONTROL_ALLOW_ORIGIN, CONNECTION, CONTENT_TYPE, ORIGIN, SEC_WEBSOCKET_ACCEPT, SEC_WEBSOCKET_EXTENSIONS, SEC_WEBSOCKET_KEY, SEC_WEBSOCKET_PROTOCOL, SEC_WEBSOCKET_VERSION, UPGRADE, USER_AGENT, VARY};
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::Value;
use topics_server_core::rusqlite::params;
use topics_server_core::Ctx;
use topics_server_hub::local::{self, Admission, Grantee, LocalHub, Principals};
use topics_server_hub::wire;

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
    Router::new().route("/ws", get(open)).with_state(app.clone())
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
pub(crate) async fn apply_effects(ctx: &Ctx, verdict: &Value, headers: &HeaderMap) {
    let agent = topics_server_people::solo::stored_user_agent(headers.get(USER_AGENT).and_then(|v| v.to_str().ok()));
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    let device = |key: &str| verdict[key].as_str().map(str::to_string);
    // Best effort, as Bun's `bestEffortWrite`.
    if let Some(device) = device("touch") {
        let written = ctx.db.write(move |db| db.execute("UPDATE devices SET last_seen_at = ?1, user_agent = COALESCE(?2, user_agent) WHERE id = ?3", params![now, agent, device]));
        if let Err(error) = written.await {
            eprintln!("[solo] touch not written: {error}");
        }
    }
    if let Some(device) = device("markNode") {
        let written = ctx.db.write(move |db| db.execute("INSERT OR IGNORE INTO node_devices (device_id, machine_id, created_at, origin) VALUES (?1, NULL, ?2, 'learned')", params![device, now]));
        if let Err(error) = written.await {
            eprintln!("[solo] markNode not written: {error}");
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
    apply_effects(&solo.ctx, &verdict, req.headers()).await;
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
        webkit: req.headers().get(USER_AGENT).and_then(|v| v.to_str().ok()).is_some_and(local::inflates_fragments_badly),
        deflate,
        desktop_shell: judged.caller.is_loopback()
            && !judged.caller.via_tunnel
            && req.headers().get(ORIGIN).and_then(|v| v.to_str().ok()).is_some_and(is_desktop_shell),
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
    use crate::channel::{Caller, Via};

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
}
