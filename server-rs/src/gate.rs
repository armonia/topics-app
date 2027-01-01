//! The access gate in front of the routers (slice S2). The decision is
//! `native/gate`; here is what a server adds: the request off the wire, the
//! refusal it sends, and the verdict it hands to Bun.
//!
//! The database is opened read-only. What the decision has to write goes to Bun
//! inside the verdict (`server/routes/access-gate.ts` writes it before routing),
//! so every table keeps one writer.

use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::extract::{ConnectInfo, State};
use axum::middleware::Next;
use hyper::header::{HeaderValue, AUTHORIZATION, CONTENT_TYPE, HOST, ORIGIN, SET_COOKIE, VARY};
use hyper::{Method, Request, Response, StatusCode, Uri};
use serde_json::{json, Value};
use topics_gate::rusqlite::Connection;
use topics_gate::{Config, Headers, Outcome, Role};
use topics_server_fleet::primary::boot_hold::node_state_headers;
use topics_server_fleet::primary::role::PrimaryRole;

use crate::channel::{Caller, Via};
use crate::proxy::plain;
use crate::App;

pub struct Gate {
    db: Arc<Mutex<Connection>>,
    db_path: String,
    state_file: PathBuf,
    auth_off: bool,
    allowed_origins: Vec<String>,
}

/// What the gate found, for the routes a slice answers here.
#[derive(Clone)]
pub struct Judged {
    pub caller: topics_server_core::Caller,
    /// Nothing is left for Bun to refuse or to write: a slice may answer.
    pub local: bool,
}

/// The header Bun reads the decision from.
#[derive(Clone)]
pub struct Verdict(pub HeaderValue);

impl Gate {
    /// From Bun's answer to `/__front/gate`. `None`: switched off, or not able to
    /// run here, and then Bun decides as it always did.
    pub fn from_info(info: &Value) -> Option<Self> {
        if info["enabled"].as_bool() != Some(true) {
            return None;
        }
        let db_path = info["db"].as_str()?.to_string();
        match topics_gate::open_read_only(db_path.as_ref()) {
            Ok(db) => {
                eprintln!("[front] the access gate runs here");
                Some(Self {
                    db: Arc::new(Mutex::new(db)),
                    db_path,
                    state_file: PathBuf::from(info["stateFile"].as_str()?),
                    auth_off: info["authOff"].as_bool() == Some(true),
                    allowed_origins: topics_gate::parse_allowed_origins(info["allowedOrigins"].as_str().unwrap_or("")),
                })
            }
            Err(error) => {
                eprintln!("[front] the access gate cannot open the database, Bun keeps deciding: {error}");
                None
            }
        }
    }

    /// `readState` of the daemon: the token only out of a whole state file.
    fn daemon_token(&self) -> Option<String> {
        let state: Value = serde_json::from_slice(&std::fs::read(&self.state_file).ok()?).ok()?;
        let whole = state["pid"].is_number() && state["port"].is_number() && state["startedAt"].is_string();
        state["token"].as_str().filter(|t| whole && t.len() == 64).map(str::to_string)
    }
}

/// `clientIpOf` of `server/lib/tunnel.ts`: what the tunnel declares is read on a
/// tunnel port alone, where the peer is always this computer. On the main port
/// it would be the say-so of anybody on the network.
pub(crate) fn client_address(headers: &hyper::HeaderMap, caller: Caller) -> IpAddr {
    let peer = caller.addr.ip();
    if caller.via != Via::Tunnel {
        return peer;
    }
    let said = headers.get("cf-connecting-ip").or_else(|| headers.get("x-forwarded-for"));
    said.and_then(|v| v.to_str().ok()).and_then(|v| v.split(',').next()?.trim().parse().ok()).unwrap_or(peer)
}

/// Without Bun: a cookie is `Secure` where the client spoke TLS to this server,
/// and only there (`publicUrl`). The route that writes it knows whether the
/// server has a certificate, not which door was knocked on.
fn plain_door_cookies(response: &mut Response<Body>) {
    let cookies: Vec<HeaderValue> = response.headers().get_all(SET_COOKIE).iter().cloned().collect();
    if !cookies.iter().any(|c| c.to_str().is_ok_and(|c| c.contains("; Secure"))) {
        return;
    }
    response.headers_mut().remove(SET_COOKIE);
    for cookie in cookies {
        let plain = cookie.to_str().ok().and_then(|c| HeaderValue::from_str(&c.replace("; Secure", "")).ok());
        response.headers_mut().append(SET_COOKIE, plain.unwrap_or(cookie));
    }
}

pub async fn layer(State(app): State<Arc<App>>, ConnectInfo(caller): ConnectInfo<Caller>, mut req: Request<Body>, next: Next) -> Response<Body> {
    let Some(gate) = &app.gate else { return next.run(req).await };
    let target = req.uri().path_and_query().map(|p| p.as_str()).unwrap_or("/");
    let Some(pathname) = topics_gate::pathname_of(target.as_bytes()) else { return plain(StatusCode::BAD_REQUEST, "Bad Request") };
    // What was judged is what gets routed and forwarded: no router sees another spelling.
    if pathname != req.uri().path() {
        let rewritten = match req.uri().query() {
            Some(query) => format!("{pathname}?{query}"),
            None => pathname.clone(),
        };
        let Ok(uri) = Uri::builder().path_and_query(rewritten).build() else { return plain(StatusCode::BAD_REQUEST, "Bad Request") };
        *req.uri_mut() = uri;
    }
    if req.method() == Method::OPTIONS || !topics_gate::is_origin_gated_path(&pathname) {
        return next.run(req).await;
    }

    let headers = Headers::from_wire(req.headers().iter().map(|(name, value)| (name.as_str(), value.as_bytes())));
    let config = Config {
        auth_off: gate.auth_off,
        allowed_origins: gate.allowed_origins.clone(),
        daemon_token: req.headers().contains_key(AUTHORIZATION).then(|| gate.daemon_token()).flatten(),
        now_ms: SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0),
    };
    let method = req.method().as_str().to_string();
    let decided = {
        let (db, method, pathname) = (gate.db.clone(), method.clone(), pathname.clone());
        let peer = caller.addr.ip().to_string();
        // SQLite waits on a busy database: off the threads that move bytes.
        tokio::task::spawn_blocking(move || {
            let db = db.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            let request = topics_gate::Request { method: &method, pathname: &pathname, headers: &headers, peer_ip: Some(&peer), via_tunnel: caller.via == Via::Tunnel };
            topics_gate::decide(&db, &config, &request)
        })
        .await
    };
    let outcome = match decided {
        Ok(Ok(outcome)) => outcome,
        Ok(Err(error)) => {
            eprintln!("[front] {method} {pathname}: {error}");
            return plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error");
        }
        Err(error) => {
            eprintln!("[front] {method} {pathname}: the gate stopped: {error}");
            return plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error");
        }
    };

    if let Some(refusal) = &outcome.refusal {
        if pathname.starts_with("/api/") {
            let said = |name| req.headers().get(name).and_then(|v: &HeaderValue| v.to_str().ok()).unwrap_or("").to_string();
            eprintln!("[front] refused {method} {pathname}: {} {} (host=\"{}\" origin=\"{}\")", refusal.status, refusal.error, said(HOST), said(ORIGIN));
        }
    }
    // Learnt here and not by a route: a node paired twice refuses most routes to
    // both servers until it knows which of the two commands.
    if pathname.starts_with("/api/nodes/") {
        learn_primary(app.solo.as_deref(), req.headers(), &outcome);
    }
    // A refusal with nothing for Bun to do is answered here, so that a stranger never reaches
    // Bun. A known device goes on: Bun writes its effects and stamps its node answers.
    // Without Bun nobody stands behind to write the effects and then refuse
    // (`applyFrontVerdict`): both happen here. `/ws` does both itself
    // (`solo_hub.rs`).
    let settled = app.solo.as_ref().filter(|_| pathname != "/ws");
    if let Some(solo) = settled {
        if let Some(device) = &outcome.effects.mark_node {
            println!("[auth] device {device} called the node routes as a Topics server: it is a node credential from now on");
        }
        let effects = json!({ "touch": outcome.effects.touch_last_seen, "markNode": outcome.effects.mark_node });
        crate::solo_hub::apply_effects(&solo.ctx, &effects, req.headers()).await;
        if outcome.refusal.is_some() {
            return superseded(app.solo.as_deref(), &pathname, req.headers(), &outcome).unwrap_or_else(|| {
                let mut response = refused(&outcome);
                if pathname.starts_with("/api/nodes/") {
                    stamp_node_state(&mut response, app.solo.as_deref(), req.headers(), &outcome);
                }
                response
            });
        }
    }
    let known = outcome.identity.as_ref().is_some_and(|id| id.device_id.is_some());
    if outcome.refusal.is_some() && !known && outcome.effects == Default::default() {
        return refused(&outcome);
    }
    let Some(verdict) = verdict(&method, &pathname, &gate.db_path, &outcome) else { return plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error") };
    let judged = Judged {
        caller: topics_server_core::Caller::new(outcome.identity.as_ref(), client_address(req.headers(), caller), caller.via == Via::Tunnel),
        local: settled.is_some() || (outcome.refusal.is_none() && outcome.effects == Default::default()),
    };
    req.extensions_mut().insert(judged);
    req.extensions_mut().insert(Verdict(verdict));
    let plain_door = app.solo.is_some() && !caller.tls;
    let asked = pathname.starts_with("/api/nodes/").then(|| req.headers().clone());
    let mut response = next.run(req).await;
    if let Some(asked) = asked {
        stamp_node_state(&mut response, app.solo.as_deref(), &asked, &outcome);
    }
    if plain_door {
        plain_door_cookies(&mut response);
    }
    response
}

/// A primary that was replaced while it was away calls a node with a credential
/// the copy may not know. A bare 401 would leave it primary: an unknown device
/// that declares an older epoch is told the epoch is over, and acts on it only
/// when a node it paired says so.
fn superseded(app: Option<&topics_server_app::App>, pathname: &str, headers: &hyper::HeaderMap, outcome: &Outcome) -> Option<Response<Body>> {
    if outcome.refusal.as_ref()?.status != 401 || !pathname.starts_with("/api/nodes/") {
        return None;
    }
    let stale = app?.services.find::<PrimaryRole>()?.reject_stale(&declared(headers))?;
    let mut res = Response::new(Body::from(stale.body));
    *res.status_mut() = StatusCode::from_u16(stale.status).unwrap_or(StatusCode::CONFLICT);
    res.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    Some(res)
}

fn declared(headers: &hyper::HeaderMap) -> std::collections::HashMap<String, String> {
    headers.iter().filter_map(|(k, v)| Some((k.as_str().to_string(), v.to_str().ok()?.to_string()))).collect()
}

/// Every answer under `/api/nodes/` tells a paired device the epoch this server
/// knows and the primary it follows: a primary waiting at boot learns from it
/// that its nodes are still with it. Added after the route, which may have just
/// adopted a newer epoch. A stranger and a replaced primary get nothing.
fn stamp_node_state(response: &mut Response<Body>, app: Option<&topics_server_app::App>, asked: &hyper::HeaderMap, outcome: &Outcome) {
    if outcome.identity.as_ref().is_none_or(|id| id.device_id.is_none()) {
        return;
    }
    let Some(role) = app.and_then(|app| app.services.find::<PrimaryRole>()) else { return };
    if role.reject_stale(&declared(asked)).is_some() {
        return;
    }
    for (name, value) in node_state_headers(Some(&role)) {
        if let Ok(value) = HeaderValue::from_str(&value) {
            response.headers_mut().insert(name, value);
        }
    }
}

fn learn_primary(app: Option<&topics_server_app::App>, headers: &hyper::HeaderMap, outcome: &Outcome) {
    let Some(device) = outcome.identity.as_ref().and_then(|id| id.device_id.as_deref()) else { return };
    if let Some(role) = app.and_then(|app| app.services.find::<PrimaryRole>()) {
        role.learn_primary(&declared(headers), device);
    }
}

fn refused(outcome: &Outcome) -> Response<Body> {
    let Some(refusal) = &outcome.refusal else { return plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error") };
    let mut res = Response::new(Body::from(refusal.body()));
    *res.status_mut() = StatusCode::from_u16(refusal.status).unwrap_or(StatusCode::FORBIDDEN);
    res.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    if let Some(origin) = outcome.cors_origin.as_deref().and_then(|o| HeaderValue::from_str(o).ok()) {
        res.headers_mut().insert("access-control-allow-origin", origin);
        res.headers_mut().insert(VARY, HeaderValue::from_static("Origin"));
    }
    res
}

/// `FrontVerdict` of `server/lib/front-channel.ts`, as one header value.
fn verdict(method: &str, pathname: &str, db: &str, outcome: &Outcome) -> Option<HeaderValue> {
    let identity = outcome.identity.as_ref().map(|id| {
        let mut identity = json!({
            "role": if id.role == Role::Owner { "owner" } else { "guest" },
            "deviceId": id.device_id,
            "principal": id.principal.as_ref().map(|p| json!({
                "principals": p.principals.iter().map(|one| json!({ "kind": one.kind.as_str(), "id": one.id })).collect::<Vec<_>>(),
                "confined": p.confined,
                "rev": p.rev,
            })),
        });
        if let Some(delegated) = &id.delegated {
            identity["delegatedAuthorizationId"] = json!(delegated.authorization_id);
            identity["delegatedCapabilityId"] = json!(delegated.capability_id);
        }
        identity
    });
    let value = json!({
        "method": method,
        "path": pathname,
        "db": db,
        "identity": identity,
        "refusal": outcome.refusal.as_ref().map(|r| json!({ "status": r.status, "code": r.code, "error": r.error })),
        "touch": outcome.effects.touch_last_seen,
        "markNode": outcome.effects.mark_node,
    });
    HeaderValue::from_str(&ascii_json(&value.to_string())).ok()
}

/// JSON with everything outside printable ASCII escaped: a header holds no more.
fn ascii_json(json: &str) -> String {
    let mut out = String::with_capacity(json.len());
    for unit in json.encode_utf16() {
        if (0x20..0x7f).contains(&unit) {
            out.push(unit as u8 as char);
        } else {
            out.push_str(&format!("\\u{unit:04x}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_verdict_fits_a_header_whatever_the_names_are() {
        let escaped = ascii_json(&json!({ "db": "/home/città 🏙/topics.db" }).to_string());
        assert!(HeaderValue::from_str(&escaped).is_ok());
        assert_eq!(serde_json::from_str::<Value>(&escaped).unwrap()["db"], "/home/città 🏙/topics.db");
    }

    #[test]
    fn switched_off_is_no_gate() {
        assert!(Gate::from_info(&json!({ "enabled": false, "db": "x", "stateFile": "y" })).is_none());
    }
}
