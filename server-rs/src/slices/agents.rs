//! The agent routes of slice S8 (`native/server-agents`) behind the front.
//!
//! Off by default: `TOPICS_RUST_AGENTS=1`, and only with the access gate on.
//! Off, nothing is claimed and every request goes to Bun.

use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, State};
use axum::routing::{MethodFilter, MethodRouter};
use axum::Router;
use hyper::header::{HeaderName, HeaderValue, ACCEPT_ENCODING, AUTHORIZATION, ORIGIN, USER_AGENT};
use hyper::{Method, Request, Response, StatusCode};
use serde_json::Value;
use topics_server_agents::{Env, Routes, PATHS};

use crate::channel::Caller;
use crate::gate::Verdict;
use crate::proxy::plain;
use crate::App;

/// The largest body Bun takes, its default.
const MAX_BODY: usize = 128 * 1024 * 1024;

pub fn router(app: &App) -> Router<Arc<App>> {
    let on = std::env::var("TOPICS_RUST_AGENTS").is_ok_and(|v| v == "1") && app.gate.is_some();
    if !on {
        return Router::new();
    }
    let routes = Arc::new(Routes::new(Env::from_process(app.config.root.clone())));
    eprintln!("[front] the agent routes are answered here");
    PATHS.iter().fold(Router::new(), |router, (path, methods)| {
        let mut claimed = MethodRouter::new();
        for method in *methods {
            let filter = if *method == "POST" { MethodFilter::POST } else { MethodFilter::GET };
            let routes = routes.clone();
            claimed = claimed.on(filter, move |State(app): State<Arc<App>>, ConnectInfo(caller): ConnectInfo<Caller>, req: Request<Body>| {
                handle(routes, app, caller, req)
            });
        }
        // Another method is still Bun's to answer.
        router.route(path, claimed.fallback(crate::slices::front_door))
    })
}

/// Only the owner with nothing for Bun to write is answered here: a paired
/// device whose last visit has to be stamped, a guest or a node go to Bun, which
/// keeps writing what the gate decided.
fn plain_owner(verdict: Option<&Verdict>) -> bool {
    let Some(said) = verdict.and_then(|v| serde_json::from_slice::<Value>(v.0.as_bytes()).ok()) else { return false };
    let idle = |v: &Value| v.is_null() || *v == Value::Bool(false);
    said["refusal"].is_null()
        && idle(&said["touch"])
        && idle(&said["markNode"])
        && (said["identity"].is_null() || said["identity"]["role"] == "owner")
}

async fn handle(routes: Arc<Routes>, app: Arc<App>, caller: Caller, req: Request<Body>) -> Response<Body> {
    // axum hands `HEAD` to a `GET` handler; Bun does not.
    if req.method() == Method::HEAD || !plain_owner(req.extensions().get::<Verdict>()) {
        return app.proxy.forward(req, caller).await;
    }
    let (parts, body) = req.into_parts();
    let body = if parts.method == Method::GET {
        Bytes::new()
    } else {
        match axum::body::to_bytes(body, MAX_BODY).await {
            Ok(body) => body,
            Err(_) => return plain(StatusCode::PAYLOAD_TOO_LARGE, "Payload Too Large"),
        }
    };
    let (parts, body, reply) = {
        let remote = !caller.addr.ip().to_canonical().is_loopback();
        // Files, SQLite and a subprocess: off the threads that move bytes.
        let answered = tokio::task::spawn_blocking(move || {
            let said = |name: HeaderName| parts.headers.get(name).and_then(|v| v.to_str().ok());
            let reply = routes.answer(&topics_server_agents::Request {
                method: parts.method.as_str(),
                path: parts.uri.path(),
                query: parts.uri.query(),
                authorization: said(AUTHORIZATION),
                daemon_token: said(HeaderName::from_static("x-daemon-token")),
                user_agent: said(USER_AGENT),
                body: &body,
            });
            let reply = reply.map(|r| r.finish(said(ORIGIN), said(ACCEPT_ENCODING), remote));
            (parts, body, reply)
        });
        match answered.await {
            Ok(answered) => answered,
            Err(error) => {
                eprintln!("[front] an agent route stopped: {error}");
                return plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error");
            }
        }
    };
    let Some(reply) = reply else {
        return app.proxy.forward(Request::from_parts(parts, Body::from(body)), caller).await;
    };
    let mut res = Response::new(Body::from(reply.body));
    *res.status_mut() = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    for (name, value) in reply.headers {
        if let Ok(value) = HeaderValue::from_str(&value) {
            res.headers_mut().insert(HeaderName::from_static(name), value);
        }
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    fn verdict(text: &'static str) -> Verdict {
        Verdict(HeaderValue::from_static(text))
    }

    #[test]
    fn whatever_bun_has_to_write_stays_with_bun() {
        let owner = verdict(r#"{"identity":{"role":"owner"},"refusal":null,"touch":false,"markNode":null}"#);
        assert!(plain_owner(Some(&owner)));
        assert!(!plain_owner(None));
        assert!(!plain_owner(Some(&verdict(r#"{"identity":{"role":"owner"},"refusal":null,"touch":true,"markNode":null}"#))));
        assert!(!plain_owner(Some(&verdict(r#"{"identity":{"role":"guest"},"refusal":null,"touch":false,"markNode":null}"#))));
    }
}
