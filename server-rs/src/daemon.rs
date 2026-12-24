//! `/__daemon/*` without Bun (`server/routes/daemon-control.ts`). It answers
//! before the access gate, as in Bun, with its own three questions: an allowed
//! host name (DNS rebinding), a caller on this computer and not through a
//! tunnel, and the token of the state file.
//!
//! SECURITY, as in Bun: whoever can read `daemon-state.json` can stop the server
//! from this computer. The file is mode 0600.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{ConnectInfo, State};
use axum::middleware::Next;
use axum::Router;
use hyper::header::{self, HeaderMap, HeaderValue};
use hyper::{Method, Request, Response, StatusCode};
use serde_json::{json, Value};
use topics_server_core::js;
use topics_server_shared::services::daemon_state::{self, DaemonState};
use topics_server_system_around::housekeeping::bundle::{bundle_breakage_reason, BundleProbe};

use crate::boot::Stop;
use crate::channel::{Caller, Via};

#[derive(Clone)]
pub struct Control {
    probe: Arc<Mutex<BundleProbe>>,
    public_dir: PathBuf,
    home: String,
    commit: Option<String>,
    allowed_origins: Arc<Vec<String>>,
    stop: Stop,
}

impl Control {
    pub fn new(public_dir: PathBuf, home: String, commit: Option<String>, stop: Stop) -> Self {
        let probe = BundleProbe::new(public_dir.clone(), 30 * 60_000, js::now_ms());
        let allowed = topics_gate::parse_allowed_origins(&std::env::var("TOPICS_ALLOWED_ORIGINS").unwrap_or_default());
        Self { probe: Arc::new(Mutex::new(probe)), public_dir, home, commit, allowed_origins: Arc::new(allowed), stop }
    }
}

/// Outside every other layer: the gate never judges these paths.
pub fn layer(router: Router, control: Control) -> Router {
    Router::new().fallback_service(router).layer(axum::middleware::from_fn_with_state(control, answer))
}

async fn answer(State(control): State<Control>, ConnectInfo(caller): ConnectInfo<Caller>, req: Request<Body>, next: Next) -> Response<Body> {
    let path = topics_gate::pathname_of(req.uri().path().as_bytes()).unwrap_or_default();
    if !path.starts_with("/__daemon/") {
        return next.run(req).await;
    }
    let Some(state) = authorized(&control, caller, req.headers()) else {
        return reply(StatusCode::UNAUTHORIZED, json!({ "error": "unauthorized" }));
    };
    let method = req.method().clone();
    match (&method, path.as_str()) {
        (&Method::GET, "/__daemon/healthz") => {
            let now = js::now_ms();
            let (ok, missing, since) = {
                let mut probe = control.probe.lock().unwrap_or_else(|p| p.into_inner());
                if let Some(line) = probe.check(bundle_breakage_reason(&control.public_dir), now) {
                    eprintln!("{line}");
                }
                let state = probe.state();
                (state.ok, state.reason.clone(), state.since)
            };
            reply(
                StatusCode::OK,
                json!({
                    "pid": state.pid,
                    "startedAt": state.started_at,
                    "uptime_ms": daemon_state::uptime_ms_since(&state.started_at) as i64,
                    "bundle": { "ok": ok, "missing": missing, "since": since },
                    // Nothing runs detached from this server yet: a restart can lose a turn.
                    "losslessRestart": false,
                    "commit": control.commit,
                }),
            )
        }
        (&Method::POST, "/__daemon/shutdown") => {
            let stop = control.stop.clone();
            // The reply first, then the same end a signal brings.
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(50)).await;
                stop.send_replace(true);
            });
            reply(StatusCode::ACCEPTED, json!({ "ok": true }))
        }
        // Answering these needs the census of what is working (and the primary role):
        // "idle" said without it would let a caller cut a running turn.
        (&Method::GET, "/__daemon/idle") => not_wired("dispatcher::what_is_still_working"),
        (&Method::POST, "/__daemon/restart-when-idle") => not_wired("dispatcher::wait_for_quiescence"),
        (&Method::POST, "/__daemon/primary-reclaim" | "/__daemon/primary-claim" | "/__daemon/primary-release" | "/__daemon/primary-switch") => {
            not_wired("fleet::primary_commands")
        }
        (&Method::POST, "/__daemon/worktree-gc") => not_wired("worktrees::run_worktree_gc"),
        _ => next.run(req).await,
    }
}

/// The three questions, in Bun's order; the state file is read fresh each time.
fn authorized(control: &Control, caller: Caller, headers: &HeaderMap) -> Option<DaemonState> {
    let said = |name| headers.get(name).and_then(|v: &HeaderValue| v.to_str().ok());
    let local = caller.via == Via::Main && topics_server_core::Caller::new(None, caller.addr.ip(), false).is_loopback();
    if !allowed_host(said(header::HOST), &control.allowed_origins) || !local {
        return None;
    }
    let token = said(header::AUTHORIZATION).and_then(bearer)?;
    daemon_state::read_state(&control.home).filter(|state| same_secret(token, &state.token))
}

fn not_wired(what: &str) -> Response<Body> {
    eprintln!("[solo] not ported: not wired: {what}");
    reply(StatusCode::NOT_IMPLEMENTED, json!({ "error": format!("not wired: {what}") }))
}

fn reply(status: StatusCode, body: Value) -> Response<Body> {
    let mut res = Response::new(Body::from(js::stringify(&body)));
    *res.status_mut() = status;
    res.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    res
}

/// `isAllowedHost` (`server/lib/auth-gate.ts`), which `native/gate` keeps to
/// itself: a name a stranger could point at this computer is refused. No `Host`
/// passes: the CLI and the hooks send none.
fn allowed_host(host: Option<&str>, allowed_origins: &[String]) -> bool {
    let Some(host) = host.filter(|h| !h.trim().is_empty()) else { return true };
    let name = |raw: &str| {
        let h = raw.trim().to_ascii_lowercase();
        let h = match h.strip_prefix('[') {
            Some(rest) => rest.split_once(']').map(|(h, _)| h.to_string()),
            // One colon is a port; more than one is a bare IPv6, which is not cut.
            None if h.matches(':').count() == 1 => h.split_once(':').map(|(h, _)| h.to_string()),
            None => Some(h),
        }?;
        let h = h.strip_suffix('.').filter(|rest| !rest.is_empty()).map_or(h.clone(), str::to_string);
        (!h.is_empty()).then_some(h)
    };
    let Some(h) = name(host) else { return false };
    let local = h == "localhost" || h.ends_with(".localhost") || h.parse::<std::net::IpAddr>().is_ok();
    local
        || h.ends_with(".local")
        || h.ends_with(".ts.net")
        || !h.contains('.')
        || allowed_origins.iter().any(|origin| {
            let authority = origin.split_once("://").map_or(origin.as_str(), |(_, rest)| rest).split('/').next().unwrap_or("");
            name(authority).as_deref() == Some(h.as_str())
        })
}

/// `^Bearer\s+([0-9a-f]{64})$`, case apart.
fn bearer(value: &str) -> Option<&str> {
    let (scheme, rest) = value.split_at_checked(6)?;
    let token = rest.trim_start();
    let shaped = scheme.eq_ignore_ascii_case("bearer") && token.len() < rest.len() && token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit());
    shaped.then_some(token)
}

/// Constant time over the whole secret.
fn same_secret(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_rebound_host_name_is_not_this_computer() {
        let allowed = ["https://topics.example.com".to_string()];
        for host in ["localhost:3333", "127.0.0.1", "[::1]:3333", "192.168.1.9:80", "box.local", "box", "topics.example.com:443"] {
            assert!(allowed_host(Some(host), &allowed), "{host}");
        }
        assert!(!allowed_host(Some("attacker.example.com"), &allowed));
        assert!(!allowed_host(Some("127.attacker.example.com"), &allowed));
        assert!(allowed_host(None, &allowed));
    }

    #[test]
    fn a_bearer_is_sixty_four_hex_digits_after_the_scheme() {
        let token = "a".repeat(64);
        assert_eq!(bearer(&format!("Bearer {token}")), Some(token.as_str()));
        assert_eq!(bearer(&format!("bearer   {token}")), Some(token.as_str()));
        for wrong in [format!("Bearer{token}"), format!("Basic {token}"), "Bearer short".into(), "é".into()] {
            assert_eq!(bearer(&wrong), None, "{wrong}");
        }
        assert!(same_secret("abc", "abc") && !same_secret("abc", "abd") && !same_secret("abc", "ab"));
    }
}
