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
use topics_server_app::wire::restart;
use topics_server_app::App;
use topics_server_browser::socket::ShellLink;
use topics_server_chat_around::api::SharedWait;
use topics_server_core::js;
use topics_server_fleet::machine::host::hostname;
use topics_server_fleet::machine::inputs::query_value;
use topics_server_fleet::primary::boot_hold::BootHold;
use topics_server_fleet::primary::fence::Fence;
use topics_server_fleet::primary::order::{order_fields, Order};
use topics_server_fleet::primary::store::{lease_refusal, process_env};
use topics_server_shared::services::daemon_state::{self, DaemonState};
use topics_server_system_around::housekeeping::bundle::{bundle_breakage_reason, BundleProbe};
use topics_server_worktrees::cleanup::GcRunner;

use crate::boot::{ask_end, End, Stop};
use crate::channel::{Caller, Via};

#[derive(Clone)]
pub struct Control {
    probe: Arc<Mutex<BundleProbe>>,
    public_dir: PathBuf,
    home: String,
    commit: Option<String>,
    allowed_origins: Arc<Vec<String>>,
    stop: Stop,
    /// The running areas, asked for when a command arrives.
    app: Arc<App>,
    /// One restart wait at a time, however often it is asked for.
    waiting: Arc<SharedWait<()>>,
}

impl Control {
    pub fn new(public_dir: PathBuf, home: String, commit: Option<String>, stop: Stop, app: Arc<App>) -> Self {
        let probe = BundleProbe::new(public_dir.clone(), 30 * 60_000, js::now_ms());
        let allowed = topics_gate::parse_allowed_origins(&std::env::var("TOPICS_ALLOWED_ORIGINS").unwrap_or_default());
        Self { probe: Arc::new(Mutex::new(probe)), public_dir, home, commit, allowed_origins: Arc::new(allowed), stop, app, waiting: Arc::default() }
    }
}

/// Outside every other layer: the gate never judges these paths.
pub fn layer(router: Router, control: Control) -> Router {
    Router::new().fallback_service(router).layer(axum::middleware::from_fn_with_state(control, answer))
}

async fn database_answers(control: &Control) -> bool {
    let db = control.app.ctx.db.clone();
    let read = tokio::task::spawn_blocking(move || {
        db.read_blocking(|db| db.prepare("SELECT id FROM tasks LIMIT 1")?.query([])?.next().map(|_| ()))
    });
    matches!(read.await, Ok(Ok(())))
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
            // `?query=1` also reads the database: the external check of the primary (MACHINE-18).
            let db = match query_value(req.uri().query(), "query").as_deref() {
                Some("1") => Some(database_answers(&control).await),
                _ => None,
            };
            let app = control.app.clone();
            let lossless = tokio::task::spawn_blocking(move || restart::lossless(&app)).await.unwrap_or(false);
            let now = js::now_ms();
            let (ok, missing, since) = {
                let mut probe = control.probe.lock().unwrap_or_else(|p| p.into_inner());
                if let Some(line) = probe.check(bundle_breakage_reason(&control.public_dir), now) {
                    eprintln!("{line}");
                }
                let state = probe.state();
                (state.ok, state.reason.clone(), state.since)
            };
            let mut body = json!({
                    "pid": state.pid,
                    "startedAt": state.started_at,
                    "uptime_ms": daemon_state::uptime_ms_since(&state.started_at) as i64,
                    "bundle": { "ok": ok, "missing": missing, "since": since },
                    // Of this moment: false while a turn runs that the broker does not keep.
                    "losslessRestart": lossless,
                    // The release it runs on, then what was compiled: same key, not always same commit.
                    "commit": control.commit,
                    "programCommit": crate::program::commit(),
            });
            if let Some(answers) = db {
                body["db"] = json!(if answers { "ok" } else { "failed" });
            }
            reply(if db == Some(false) { StatusCode::SERVICE_UNAVAILABLE } else { StatusCode::OK }, body)
        }
        (&Method::POST, "/__daemon/shutdown") => {
            let stop = control.stop.clone();
            // The reply first, then the same end a signal brings.
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(50)).await;
                ask_end(&stop, End::Stop);
            });
            reply(StatusCode::ACCEPTED, json!({ "ok": true }))
        }
        (&Method::GET, "/__daemon/background-browser") => background_browser(&control.app),
        (&Method::GET, "/__daemon/idle") => idle(&control).await,
        (&Method::POST, "/__daemon/restart-when-idle") => restart_when_idle(&control).await,
        (&Method::POST, "/__daemon/primary-reclaim") => by_the_person(&control, "/__daemon/primary-reclaim", req).await,
        (&Method::POST, "/__daemon/primary-release") => by_the_person(&control, "/__daemon/primary-release", req).await,
        (&Method::POST, "/__daemon/primary-claim") => by_the_person(&control, "/__daemon/primary-claim", req).await,
        // Restores the replica aside and says how old it is: nothing changes, so no signature.
        (&Method::POST, "/__daemon/primary-claim-preview") => {
            let (status, answer) = topics_server_app::wire::primary_claim_preview(control.app.clone()).await;
            reply(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), answer)
        }
        (&Method::POST, "/__daemon/primary-switch") => by_the_person(&control, "/__daemon/primary-switch", req).await,
        // What a switch or a reclaim would sign: nothing changes, so no signature.
        (&Method::POST, "/__daemon/primary-order") => {
            let body = axum::body::to_bytes(req.into_body(), 64 * 1024).await.unwrap_or_default();
            let (status, answer) = topics_server_app::wire::primary_order(control.app.clone(), serde_json::from_slice(&body).unwrap_or_default()).await;
            reply(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), answer)
        }
        (&Method::POST, "/__daemon/worktree-gc") => worktree_gc(&control.app, req.uri().query()).await,
        _ => next.run(req).await,
    }
}

/// The desktop shell listens here for the pages to host in the background: one
/// order per line, for as long as it stays connected.
fn background_browser(app: &App) -> Response<Body> {
    let Some(link) = app.services.find::<ShellLink>() else {
        return not_wired("server-browser::socket::ShellLink");
    };
    let Some(orders) = link.open() else {
        return reply(StatusCode::CONFLICT, json!({ "error": "another desktop app is already connected" }));
    };
    let mut res = Response::new(Body::from_stream(orders));
    res.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/x-ndjson"));
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

/// Whether a turn is in flight. 503 when it cannot be told: never "idle".
async fn idle(control: &Control) -> Response<Body> {
    let (app, waiting) = (control.app.clone(), control.waiting.clone());
    // The dispatcher is asked on its own thread.
    match tokio::task::spawn_blocking(move || restart::idle(&app, &waiting)).await {
        Ok(Ok(body)) => reply(StatusCode::OK, body),
        Ok(Err(error)) => reply(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": error })),
        Err(error) => reply(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": error.to_string() })),
    }
}

/// 202 at once; the server stops when nothing is in flight, and the supervisor
/// starts it again. Asked twice, the second joins the wait of the first.
async fn restart_when_idle(control: &Control) -> Response<Body> {
    let (app, waiting) = (control.app.clone(), control.waiting.clone());
    let Ok(body) = tokio::task::spawn_blocking(move || restart::accepted(&app, &waiting)).await else {
        return reply(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "the restart gate did not answer" }));
    };
    let (app, waiting, stop) = (control.app.clone(), control.waiting.clone(), control.stop.clone());
    tokio::spawn(async move {
        if restart::wait_until_idle(app, &waiting).await.is_some() {
            ask_end(&stop, End::Restart);
        }
    });
    reply(StatusCode::ACCEPTED, body)
}

/// The four commands that move the primary: the token of the state file says the
/// caller is on this computer, the signature that it is the person.
async fn by_the_person(control: &Control, target: &'static str, req: Request<Body>) -> Response<Body> {
    // The token was judged already, as the way in; left here it would read as an agent's credential.
    let mut headers = req.headers().clone();
    headers.remove(header::AUTHORIZATION);
    let body = axum::body::to_bytes(req.into_body(), 64 * 1024).await.unwrap_or_default();
    // What the person signed, kept to show it to the other computers.
    let said = |name| headers.get(name).and_then(|v: &HeaderValue| v.to_str().ok()).map(str::to_string);
    let order = Order {
        target: target.to_string(),
        body: String::from_utf8_lossy(&body).into_owned(),
        signature: said("x-topics-person-signature"),
        passkey: said("x-topics-passkey"),
    };
    if let Some(refusal) = topics_server_app::wire::person_signed(control.app.clone(), target, headers, body.to_vec()).await {
        return reply(StatusCode::FORBIDDEN, refusal);
    }
    let body = serde_json::from_slice(&body).unwrap_or_default();
    let (status, answer) = match target {
        "/__daemon/primary-reclaim" => return primary_reclaim(control, order).await,
        "/__daemon/primary-release" => return primary_release(&control.app),
        "/__daemon/primary-claim" => topics_server_app::wire::primary_claim(control.app.clone(), body, order).await,
        _ => topics_server_app::wire::primary_switch(control.app.clone(), body, order).await,
    };
    reply(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), answer)
}

/// `handlePrimaryReclaim`: the way out of an uncertain switch.
async fn primary_reclaim(control: &Control, order: Order) -> Response<Body> {
    if topics_server_app::wire::switch_running() {
        return reply(StatusCode::CONFLICT, json!({ "error": "a switch is running", "code": "switch_in_progress" }));
    }
    if let Some((code, error)) = lease_refusal(&process_env()) {
        return reply(StatusCode::CONFLICT, json!({ "ok": false, "code": code, "error": error }));
    }
    let Some(fence) = control.app.services.find::<Fence>() else {
        return reply(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "the primary role is not wired on this server", "code": "unavailable" }));
    };
    // The other computers take the new epoch only from an order that names it.
    if let Some(epoch) = fence.reclaim_epoch() {
        let (primary, host) = (fence.role().local_machine_id(), hostname());
        if !order.names(epoch, &primary) || order.host().as_deref() != Some(host.as_str()) {
            let error = "what was signed is not what this reclaim would do: ask again and confirm";
            return reply(StatusCode::CONFLICT, json!({ "ok": false, "code": "order_outdated", "error": error, "order": order_fields(epoch, &primary, &host) }));
        }
        fence.role().record_order(&order);
    }
    match tokio::task::spawn_blocking(move || fence.reclaim()).await {
        // The reclaim asks for the restart itself, a moment after this answer.
        Ok(Ok(epoch)) => reply(StatusCode::OK, json!({ "ok": true, "epoch": epoch })),
        Ok(Err((code, error))) => {
            let status = if code == "error" { StatusCode::INTERNAL_SERVER_ERROR } else { StatusCode::CONFLICT };
            reply(status, json!({ "ok": false, "code": code, "error": error }))
        }
        Err(error) => reply(StatusCode::INTERNAL_SERVER_ERROR, json!({ "ok": false, "code": "error", "error": error.to_string() })),
    }
}

/// `handlePrimaryRelease`: ends the boot wait for the nodes by hand.
fn primary_release(app: &App) -> Response<Body> {
    let Some(hold) = app.services.find::<BootHold>() else {
        return not_wired("server-fleet::BootHold");
    };
    let released = hold.release_by_hand();
    let mut res = if released {
        reply(StatusCode::OK, json!({ "ok": true }))
    } else {
        reply(StatusCode::CONFLICT, json!({ "ok": false, "code": "not_waiting", "error": "this server is not waiting for its nodes" }))
    };
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

/// One collector pass on demand; `?dryRun=1` only says what a pass would do.
async fn worktree_gc(app: &App, query: Option<&str>) -> Response<Body> {
    // NOT WIRED until the worktrees area registers its collector: it needs
    // `RunnerPorts` (who is inside a folder) and nobody implements them yet.
    let Some(runner) = app.services.find::<GcRunner>() else {
        return not_wired("worktrees::run_worktree_gc");
    };
    let dry_run = query_value(query, "dryRun").as_deref() == Some("1");
    let weigh = query_value(query, "weigh").as_deref() != Some("0");
    let done = tokio::task::spawn_blocking(move || {
        if dry_run {
            let plan = runner.plan_worktree_gc(weigh);
            let status = if plan.is_some() { StatusCode::OK } else { StatusCode::INTERNAL_SERVER_ERROR };
            (status, json!({ "ok": plan.is_some(), "dryRun": true, "plan": plan }))
        } else {
            (StatusCode::OK, json!({ "ok": true, "summary": runner.run_worktree_gc() }))
        }
    })
    .await;
    match done {
        Ok((status, body)) => reply(status, body),
        Err(error) => reply(StatusCode::INTERNAL_SERVER_ERROR, json!({ "ok": false, "error": error.to_string() })),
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
    topics_server_app::say_not_ported(&format!("not wired: {what}"));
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
