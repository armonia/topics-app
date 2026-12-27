//! Slice S5, terminals: the three routes `native/server-terminals` can answer
//! without any state of Bun. Off by default (`rustTerminalsEnabled`).
//!
//! Everything else, `/ws/terminal` included, needs the roster Bun keeps in
//! memory and stays with the proxy. So does any request of these three that
//! would ask of this server something only Bun does.

use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::{ConnectInfo, State};
use axum::routing::get;
use axum::Router;
use hyper::header::{HeaderValue, ACCEPT_ENCODING, AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE, ORIGIN};
use hyper::{Method, Request, Response, StatusCode};
use serde_json::Value;
use topics_server_terminals::slice::{self, Route};
use topics_server_terminals::{Host, Reply};

use crate::channel::Caller;
use crate::gate::Verdict;
use crate::App;

/// `MIN_COMPRESS_BYTES` of `server/lib/compress-json.ts`: from here up Bun
/// compresses what leaves for another machine.
const COMPRESSED_FROM: usize = 1400;

pub fn router() -> Router<Arc<App>> {
    Router::new()
        .route("/api/terminal/sessions/dormant", get(answer))
        .route("/api/terminal/sessions/{id}/buffer", get(answer))
        .route("/api/topics/{id}/environment", get(answer))
}

/// The database of a request the gate let through with nothing left for Bun to
/// do: no refusal, no write, the owner asking. Without a gate there is no
/// verdict, and every request is Bun's.
fn judged(req: &Request<Body>) -> Option<PathBuf> {
    let header = req.extensions().get::<Verdict>()?;
    let verdict: Value = serde_json::from_str(header.0.to_str().ok()?).ok()?;
    let nothing_to_do = verdict["refusal"].is_null() && verdict["touch"].is_null() && verdict["markNode"].is_null();
    let owner = verdict["identity"].is_null() || verdict["identity"]["role"] == "owner";
    let same_request = verdict["method"] == req.method().as_str() && verdict["path"] == req.uri().path();
    (nothing_to_do && owner && same_request).then(|| verdict["db"].as_str().map(PathBuf::from))?
}

/// What Bun adds to an answer around the route, or checks before it, is left to Bun.
fn bun_has_more_to_do(req: &Request<Body>) -> bool {
    // CORS of the desktop shell, and the fence against a replaced primary.
    req.method() != Method::GET || req.headers().contains_key(ORIGIN) || req.headers().keys().any(|name| name.as_str().starts_with("x-topics-primary"))
}

fn header(req: &Request<Body>, name: impl hyper::header::AsHeaderName) -> Option<String> {
    req.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_string)
}

/// Takes what it needs out of the request and hands back the work: the request
/// itself is not `Sync`, and may still have to be forwarded.
fn local(app: &App, req: &Request<Body>) -> Option<impl FnOnce() -> Option<Reply> + Send + 'static> {
    if bun_has_more_to_do(req) {
        return None;
    }
    let db = judged(req)?;
    let (path, query) = (req.uri().path().to_string(), req.uri().query().map(str::to_string));
    let (authorization, token) = (header(req, AUTHORIZATION), header(req, "x-daemon-token"));
    let cwd = std::fs::canonicalize(&app.config.root).unwrap_or_else(|_| app.config.root.clone());
    Some(move || {
        let var = |name: &str| std::env::var(name).ok();
        let route: Route = slice::route(&path)?;
        let request = slice::Request { route, query: query.as_deref(), authorization: authorization.as_deref(), daemon_token: token.as_deref() };
        slice::handle(&Host { cwd, var: &var }, &db, &request)
    })
}

async fn answer(State(app): State<Arc<App>>, ConnectInfo(caller): ConnectInfo<Caller>, req: Request<Body>) -> Response<Body> {
    let remote = !caller.addr.ip().to_canonical().is_loopback() && req.headers().contains_key(ACCEPT_ENCODING);
    let reply = match local(&app, &req) {
        // SQLite, files and the bridge wait: off the threads that move bytes.
        Some(work) => tokio::task::spawn_blocking(work).await.ok().flatten(),
        None => None,
    };
    match reply {
        Some(reply) if !(remote && reply.body.len() >= COMPRESSED_FROM) => response(reply),
        _ => app.proxy.forward(req, caller).await,
    }
}

fn response(reply: Reply) -> Response<Body> {
    let mut res = Response::new(Body::from(reply.body));
    *res.status_mut() = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    res.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    res.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    fn judged_with(verdict: Value) -> Option<PathBuf> {
        let mut req = Request::builder().uri("/api/terminal/sessions/dormant").body(Body::empty()).unwrap();
        req.extensions_mut().insert(Verdict(HeaderValue::from_str(&verdict.to_string()).unwrap()));
        judged(&req)
    }

    #[test]
    fn only_a_clean_pass_of_the_owner_is_answered_here() {
        let clean = serde_json::json!({ "method": "GET", "path": "/api/terminal/sessions/dormant", "db": "/d.db", "identity": null, "refusal": null, "touch": null, "markNode": null });
        assert_eq!(judged_with(clean.clone()), Some("/d.db".into()));
        for (key, value) in [
            ("touch", serde_json::json!("device")),
            ("markNode", serde_json::json!("device")),
            ("refusal", serde_json::json!({ "status": 401 })),
            ("identity", serde_json::json!({ "role": "guest" })),
            ("path", serde_json::json!("/api/other")),
        ] {
            let mut verdict = clean.clone();
            verdict[key] = value;
            assert_eq!(judged_with(verdict), None, "{key}");
        }
        let unjudged = Request::builder().body(Body::empty()).unwrap();
        assert_eq!(judged(&unjudged), None, "no gate, no answer here");
    }
}
