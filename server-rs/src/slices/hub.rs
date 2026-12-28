//! Slice S4, id `hub`: `/ws` is held here (`native/server-hub`), off unless the
//! `rustSlices` setting or `TOPICS_RUST_SLICES` names it.
//!
//! Its route is merged apart from the other slices: it needs the proxy, which a
//! `Router<Ctx>` does not have, and it must not sit behind their guard, because
//! an upgrade forwarded to Bun as it is would be answered with an admission.
//! Who gets in stays Bun's to say: the upgrade request goes to it as it came, with
//! the gate's verdict when the gate runs here, and while the channel is open Bun
//! answers with the socket's data instead of upgrading. Refusals reach the client
//! as Bun wrote them. The terminal, browser and voice sockets are forwarded.

use std::sync::Arc;

use axum::body::Body;
use axum::extract::{ConnectInfo, Extension, State};
use axum::routing::get;
use axum::Router;
use hyper::header::{HeaderMap, HeaderValue, ACCEPT_ENCODING, CONNECTION, SEC_WEBSOCKET_ACCEPT, SEC_WEBSOCKET_EXTENSIONS, SEC_WEBSOCKET_KEY, SEC_WEBSOCKET_PROTOCOL, SEC_WEBSOCKET_VERSION, UPGRADE};
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use topics_server_core::{Ctx, Slice};
use topics_server_hub::hub::Hub;
use topics_server_hub::wire;

use crate::channel::Caller;
use crate::gate::Verdict;
use crate::proxy::plain;
use crate::App;

const ADMIT: &str = "x-topics-front-hub";

pub const ID: &str = "hub";

/// The entry of the registry: the switch. It owns no table and claims no route there.
pub struct Sockets;

impl Slice for Sockets {
    fn id(&self) -> &str {
        ID
    }

    fn router(&self) -> Router<Ctx> {
        Router::new()
    }
}

pub fn router(app: &App) -> Router<Arc<App>> {
    let (port, secret) = app.proxy.channel();
    let hub = Hub::connect(port, secret.to_string());
    Router::new().route("/ws", get(open)).layer(Extension(hub))
}

/// The key of a request that is a WebSocket upgrade; `front-hub.ts` asks the same.
fn upgrade_key<B>(req: &Request<B>) -> Option<HeaderValue> {
    let is = |name, value: &str| req.headers().get(name).and_then(|v: &HeaderValue| v.to_str().ok()).is_some_and(|v| v.eq_ignore_ascii_case(value));
    if req.method() != Method::GET || !is(UPGRADE, "websocket") || !is(SEC_WEBSOCKET_VERSION, "13") {
        return None;
    }
    req.headers().get(SEC_WEBSOCKET_KEY).cloned()
}

fn every(headers: &HeaderMap, name: hyper::header::HeaderName) -> String {
    headers.get_all(name).iter().filter_map(|v| v.to_str().ok()).collect::<Vec<_>>().join(",")
}

async fn open(State(app): State<Arc<App>>, Extension(hub): Extension<Hub>, ConnectInfo(caller): ConnectInfo<Caller>, mut req: Request<Body>) -> Response<Body> {
    let Some(key) = upgrade_key(&req) else { return app.proxy.forward(req, caller).await };
    if !hub.ready().await {
        return app.proxy.forward(req, caller).await;
    }

    // A copy goes to Bun: the connection to upgrade stays with the original.
    let mut ask = Request::new(Body::empty());
    *ask.uri_mut() = req.uri().clone();
    *ask.headers_mut() = req.headers().clone();
    // The answer is read here.
    ask.headers_mut().remove(ACCEPT_ENCODING);
    if let Some(verdict) = req.extensions().get::<Verdict>() {
        ask.extensions_mut().insert(verdict.clone());
    }
    let answer = app.proxy.forward(ask, caller).await;
    if answer.status() == StatusCode::SWITCHING_PROTOCOLS {
        // The channel dropped between the two looks: the window knocks again.
        return plain(StatusCode::BAD_GATEWAY, "Bad Gateway");
    }
    if !answer.headers().contains_key(ADMIT) {
        return answer;
    }
    let Ok(data) = axum::body::to_bytes(answer.into_body(), 64 * 1024).await else { return plain(StatusCode::BAD_GATEWAY, "Bad Gateway") };
    let Ok(data) = String::from_utf8(data.into()) else { return plain(StatusCode::BAD_GATEWAY, "Bad Gateway") };

    let deflate = wire::accepts_deflate(&every(req.headers(), SEC_WEBSOCKET_EXTENSIONS));
    let protocol = every(req.headers(), SEC_WEBSOCKET_PROTOCOL);
    let upgrade = hyper::upgrade::on(&mut req);
    tokio::spawn(async move {
        match upgrade.await {
            Ok(upgraded) => hub.serve(TokioIo::new(upgraded), data, deflate).await,
            Err(_) => hub.abandon(&data),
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
