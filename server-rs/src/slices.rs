//! The registry of the ported slices.
//!
//! A slice implements `topics_server_core::Slice` and is listed in [`all`]. It
//! is off by default; the `rustSlices` setting or `TOPICS_RUST_SLICES` switches
//! it on by id (`all` for every one), read at start. Every path and method no
//! switched-on slice claims goes to the bundle and then to Bun.
//!
//! A claimed route still goes to Bun when the gate has something left to refuse
//! or to write, on a gated path while the gate is off, for `HEAD`, and for a
//! request signed by a person (Bun checks the signature).
//!
//! The access gate (slice S2, `gate.rs`) is layered in front of all of it.

pub mod browser;

use topics_server_fleet::primary::fence::Fence;
use std::collections::HashMap;
use std::io::Write;
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, State};
use axum::middleware::Next;
use axum::Router;
use hyper::header::{self, HeaderMap, HeaderValue};
use hyper::{Method, Request, Response};
use serde_json::Value;
use topics_server_core::{dirs, settings, Bun, Caller as Asker, Ctx, Db, Events, Slice};

use crate::channel::{Caller, Via};
use crate::config::Config;
use crate::gate::Judged;
use crate::{files_slice, gate, metering_slice, solo, tasks_api_slice, App};

mod people;
mod machine;
#[path = "mcp_slice.rs"]
mod mcp_slice;

#[path = "chat_api_slice.rs"]
mod chat_api_slice;

/// Every slice this binary has: one line each.
pub fn all() -> Vec<Box<dyn Slice>> {
    let mut slices: Vec<Box<dyn Slice>> = vec![
        Box::new(files_slice::Files::default()),
        Box::new(people::People),
        Box::new(topics_server_usage::UsageSlice::default()),
        Box::new(machine::Machine::default()),
        Box::new(topics_server_agents::slice::Agents),
        Box::new(metering_slice::Metering),
        Box::new(chat_api_slice::ChatApi),
        Box::new(tasks_api_slice::Tasks::default()),
        Box::new(hub::Sockets),
    ];
    slices.extend(mcp_slice::wired());
    slices
}

pub struct Enabled {
    slices: Vec<Box<dyn Slice>>,
    ctx: Ctx,
}

/// `info` is Bun's answer to `/__front/gate`, where the database is named.
pub fn switch_on(available: Vec<Box<dyn Slice>>, config: &Config, info: Option<&Value>, port: u16, secret: &str) -> Option<Enabled> {
    let database = info.and_then(|i| i["db"].as_str()).map(std::path::PathBuf::from);
    let env = std::env::var("TOPICS_RUST_SLICES").ok();
    let settings = match Db::new(database.clone(), []).read_blocking(settings::read) {
        Ok(settings) => settings,
        Err(error) => {
            if env.is_none() {
                eprintln!("[front] no settings, no slice is on: {error}");
            }
            Default::default()
        }
    };
    let ids = settings::slice_ids(env.as_deref(), &settings);
    for id in ids.iter().filter(|id| *id != "all" && !available.iter().any(|s| s.id() == *id)) {
        eprintln!("[front] no slice is called {id}");
    }
    let slices: Vec<Box<dyn Slice>> = available.into_iter().filter(|s| ids.iter().any(|id| id == "all" || id == s.id())).collect();
    if slices.is_empty() {
        return None;
    }
    let mut owners = HashMap::new();
    for slice in &slices {
        for table in slice.owned_tables() {
            if let Some(other) = owners.insert(*table, slice.id()) {
                // A programming mistake that must not reach a database.
                panic!("table {table} is claimed by both {other} and {}", slice.id());
            }
        }
    }
    eprintln!("[front] slices on: {}", slices.iter().map(|s| s.id()).collect::<Vec<_>>().join(", "));
    let bun = Bun::new(port, secret);
    let ctx = Ctx {
        db: Db::for_chats(database, owners.keys().map(|t| t.to_string())),
        home: dirs::home(),
        data_dir: dirs::data_dir(&config.root),
        caller: Asker::unknown(),
        events: Events::new(bun.clone()),
        bun,
    };
    Some(Enabled { slices, ctx })
}

mod prefs;

mod terminals;

mod browser_api;
mod hub;

/// What the routes get without Bun: this process writes every table.
/// `fenced`: the primary was handed over and this database must not change, so
/// no table is this process's to write.
pub fn sole_context(config: &Config, database: std::path::PathBuf, port: u16, secret: &str, fenced: bool) -> Ctx {
    let bun = Bun::new(port, secret);
    Ctx {
        db: Db::for_chats(Some(database), (!fenced).then(|| topics_server_core::SOLE_WRITER.to_string())),
        home: dirs::home(),
        data_dir: dirs::data_dir(&config.root),
        caller: Asker::unknown(),
        events: Events::new(bun.clone()),
        bun,
    }
}

async fn fenced(State(fence): State<std::sync::Arc<Fence>>, req: Request<Body>, next: axum::middleware::Next) -> axum::response::Response {
    let path = topics_gate::pathname_of(req.uri().path().as_bytes()).unwrap_or_default();
    let method = req.method().as_str();
    let Some(refusal) = fence.retired_refusal(&path, method).or_else(|| fence.boot_hold_refusal(&path, method)) else {
        return next.run(req).await;
    };
    let mut res = axum::response::Response::new(Body::from(refusal.body));
    *res.status_mut() = hyper::StatusCode::from_u16(refusal.status).unwrap_or(hyper::StatusCode::CONFLICT);
    for (name, value) in refusal.headers {
        res.headers_mut().insert(hyper::header::HeaderName::from_static(name), hyper::header::HeaderValue::from_static(value));
    }
    res
}

pub fn router(app: Arc<App>) -> Router {
    let mut routes: Router = Router::new();
    if let Some(solo) = &app.solo {
        let ported = solo.router();
        // A layer on a router without routes is a panic.
        if ported.has_routes() {
            routes = routes.merge(ported.with_state(solo.ctx.clone()).route_layer(axum::middleware::from_fn_with_state(app.clone(), guard)));
        }
        // Route groups served without Bun by this crate, each in its own file.
        routes = routes
            .merge(crate::solo_files::router(&app))
            .merge(crate::solo_hub::router(&app));
    }
    if let Some(enabled) = &app.slices {
        for slice in &enabled.slices {
            // The app socket needs the proxy and no guard: Bun decides who opens it.
            if slice.id() == hub::ID {
                routes = routes.merge(hub::router(&app).with_state(app.clone()));
                continue;
            }
            let router = slice.router();
            // A slice nobody wired has no route here (`tasks-api` behind Bun): a layer on it is a panic.
            if router.has_routes() {
                let router = router.with_state(enabled.ctx.clone());
                routes = routes.merge(router.route_layer(axum::middleware::from_fn_with_state(app.clone(), guard)));
            }
        }
    }
    // The slices written before the shared base bring their own guard and take the app itself.
    // Without Bun they are not mounted: they would only forward, and the wiring owns those paths.
    let routes = if app.solo.is_some() {
        routes
    } else {
        routes
            .merge(prefs::router(app.clone()).with_state(app.clone()))
            .merge(terminals::router().with_state(app.clone()))
            .merge(browser_api::router().with_state(app.clone()))
    };
    // What no slice claims, and a claimed path asked with another method, is Bun's.
    let routes = routes
        .fallback_service(Router::new().fallback(front_door).with_state(app.clone()))
        .method_not_allowed_fallback({
            let app = app.clone();
            move |ConnectInfo(caller): ConnectInfo<Caller>, req: Request<Body>| front_door(State(app.clone()), ConnectInfo(caller), req)
        });
    // The gate is outside the routers: it judges, and may rewrite the path, before any of them matches.
    let routes = Router::new().fallback_service(routes);
    // Without Bun, the fence of a handed over primary and the boot wait answer here, right
    // after the gate (`gatedRefusal`): a caller it refuses learns nothing about the primary.
    let fence = app.solo.as_ref().and_then(|solo| solo.services.find::<Fence>());
    let routes = match fence {
        Some(fence) => routes.layer(axum::middleware::from_fn_with_state(fence, fenced)),
        None => routes,
    };
    // Between the gate and every route, as in Bun: a route that takes any method never sees a preflight.
    let routes = if app.solo.is_some() { routes.layer(axum::middleware::from_fn(solo::preflight)) } else { routes };
    routes.layer(axum::middleware::from_fn_with_state(app, gate::layer))
}

async fn front_door(State(app): State<Arc<App>>, ConnectInfo(caller): ConnectInfo<Caller>, req: Request<Body>) -> Response<Body> {
    if app.solo.is_some() {
        if let Some(res) = crate::solo_static::answer(&app, req.method().clone(), req.uri().path().to_string(), req.headers().get(header::RANGE).and_then(|v| v.to_str().ok()).map(str::to_string)).await {
            return res;
        }
    }
    let uri = req.uri();
    match app.assets.answer(req.method(), uri.path(), uri.query(), req.headers()).await {
        Some(res) => res,
        None => app.proxy.forward(req, caller).await,
    }
}

/// Where a claimed route's request goes.
#[derive(Debug, PartialEq)]
enum Way {
    /// To Bun.
    Forward,
    /// Answered 404 here, as Bun answers a `HEAD` on the API.
    NoHead,
    /// The route of this server.
    Here,
}

/// `allowed`: the gate leaves nothing to refuse or to write.
///
/// With Bun behind, a `HEAD` and a request signed by a person are Bun's too.
/// Without it they stay here. SECURITY: the signature headers give nothing at
/// this door, a signed request is exactly as trusted as an unsigned one. Bun's
/// gate never reads them: the route of a reserved action verifies them
/// (`isVerifiedPerson`), and here too each such route asks its own
/// `is_verified_person` port and refuses without it.
fn way(solo: bool, allowed: bool, signed: bool, head: bool, path: &str) -> Way {
    if !allowed || (!solo && (signed || head)) {
        Way::Forward
    } else if solo && head && path.starts_with("/api/") {
        Way::NoHead
    } else {
        Way::Here
    }
}

/// In front of every route a slice claims: may it answer this request?
pub(crate) async fn guard(State(app): State<Arc<App>>, ConnectInfo(caller): ConnectInfo<Caller>, mut req: Request<Body>, next: Next) -> Response<Body> {
    let judged = req.extensions().get::<Judged>().cloned();
    let allowed = match &judged {
        Some(judged) => judged.local,
        None => !topics_gate::is_origin_gated_path(req.uri().path()),
    };
    let signed = req.headers().contains_key("x-topics-person-signature") || req.headers().contains_key("x-topics-passkey");
    let answer = match way(app.solo.is_some(), allowed, signed, req.method() == Method::HEAD, req.uri().path()) {
        Way::Forward => return app.proxy.forward(req, caller).await,
        way => way,
    };
    let asker = judged.map(|j| j.caller).unwrap_or_else(|| Asker::new(None, gate::client_address(req.headers(), caller), caller.via == Via::Tunnel));
    let remote = !asker.is_loopback();
    let asked = req.headers().clone();
    let line = format!("{} {}", req.method(), req.uri().path());
    req.extensions_mut().insert(asker);
    let mut response = match answer {
        // Bun's routes match `GET`: a `HEAD` on the API finds none of them.
        Way::NoHead => crate::proxy::plain(hyper::StatusCode::NOT_FOUND, "Not Found"),
        _ => next.run(req).await,
    };
    if response.status().is_client_error() || response.status().is_server_error() {
        eprintln!("[front] {line} - {}", response.status().as_u16());
    }
    desktop_cors(&asked, &mut response);
    if remote {
        response = compress(&asked, response).await;
    }
    response
}

/// `applyDesktopCors`: the desktop shell serves the UI itself and calls across origins.
fn desktop_cors(asked: &HeaderMap, response: &mut Response<Body>) {
    let shell = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"];
    let Some(origin) = asked.get(header::ORIGIN).filter(|o| o.to_str().is_ok_and(|o| shell.contains(&o))) else { return };
    response.headers_mut().insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
    response.headers_mut().insert(header::VARY, HeaderValue::from_static("Origin"));
}

/// Below one packet compressing saves no round trip (`server/lib/compress-json.ts`).
const MIN_COMPRESS_BYTES: usize = 1400;

/// `pickEncoding`: brotli before gzip, a weight of zero or an unreadable one refuses.
fn pick_encoding(accept: &str) -> Option<&'static str> {
    let weights: HashMap<String, f64> = accept
        .split(',')
        .filter_map(|part| {
            let mut params = part.split(';');
            let token = params.next()?.trim().to_ascii_lowercase();
            let weight = params.filter_map(|p| p.split_once('=')).filter(|(k, _)| k.trim().eq_ignore_ascii_case("q")).map(|(_, v)| v.trim().parse().unwrap_or(0.0)).next_back().unwrap_or(1.0);
            (!token.is_empty()).then_some((token, weight))
        })
        .collect();
    ["br", "gzip"].into_iter().find(|e| weights.get(*e).or_else(|| weights.get("*")).is_some_and(|q| *q > 0.0))
}

/// Bun compresses a JSON answer toward whoever is not on this computer.
async fn compress(asked: &HeaderMap, response: Response<Body>) -> Response<Body> {
    let json = response.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).is_some_and(|v| v.to_ascii_lowercase().starts_with("application/json"));
    let encoding = asked.get(header::ACCEPT_ENCODING).and_then(|v| v.to_str().ok()).and_then(pick_encoding);
    let bodyless = matches!(response.status().as_u16(), 101 | 204 | 205 | 304);
    let (Some(encoding), true, false, false) = (encoding, json, bodyless, response.headers().contains_key(header::CONTENT_ENCODING)) else { return response };
    let (mut head, body) = response.into_parts();
    let Ok(raw) = axum::body::to_bytes(body, usize::MAX).await else { return crate::proxy::plain(hyper::StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error") };
    if raw.len() < MIN_COMPRESS_BYTES {
        return Response::from_parts(head, Body::from(raw));
    }
    let Ok(Ok(packed)) = tokio::task::spawn_blocking(move || pack(encoding, &raw)).await else { return crate::proxy::plain(hyper::StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error") };
    head.headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static(encoding));
    head.headers.remove(header::CONTENT_LENGTH);
    let vary = match head.headers.get(header::VARY).and_then(|v| v.to_str().ok()) {
        None => Some("Accept-Encoding".to_string()),
        Some(v) if !v.to_ascii_lowercase().contains("accept-encoding") => Some(format!("{v}, Accept-Encoding")),
        Some(_) => None,
    };
    if let Some(vary) = vary.and_then(|v| HeaderValue::from_str(&v).ok()) {
        head.headers.insert(header::VARY, vary);
    }
    Response::from_parts(head, Body::from(packed))
}

fn pack(encoding: &str, raw: &Bytes) -> std::io::Result<Vec<u8>> {
    let mut out = Vec::new();
    if encoding == "br" {
        let params = brotli::enc::BrotliEncoderParams { quality: 4, size_hint: raw.len(), ..Default::default() };
        brotli::BrotliCompress(&mut raw.as_ref(), &mut out, &params)?;
    } else {
        let mut gzip = flate2::write::GzEncoder::new(&mut out, flate2::Compression::new(6));
        gzip.write_all(raw)?;
        gzip.finish()?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_head_stays_here_without_bun_and_finds_no_api_route() {
        assert_eq!(way(false, true, false, true, "/api/topics"), Way::Forward);
        assert_eq!(way(true, true, false, true, "/api/topics"), Way::NoHead);
        assert_eq!(way(true, true, false, true, "/media/clip.mp4"), Way::Here);
        assert_eq!(way(true, false, false, true, "/media/clip.mp4"), Way::Forward);
    }

    #[test]
    fn a_signed_request_stays_here_without_bun_and_opens_nothing_more() {
        assert_eq!(way(false, true, true, false, "/api/app-settings"), Way::Forward);
        assert_eq!(way(true, true, true, false, "/api/app-settings"), Way::Here);
        // What the gate refuses stays refused, signature or not.
        assert_eq!(way(true, false, true, false, "/api/app-settings"), way(true, false, false, false, "/api/app-settings"));
    }

    #[test]
    fn the_encoding_is_the_one_bun_would_pick() {
        assert_eq!(pick_encoding("gzip, br"), Some("br"));
        assert_eq!(pick_encoding("br;q=0, gzip"), Some("gzip"));
        assert_eq!(pick_encoding("*"), Some("br"));
        assert_eq!(pick_encoding("identity"), None);
    }
}
