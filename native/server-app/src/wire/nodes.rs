//! `native/server-nodes` in the server without Bun: this computer seen as a node.
//!
//! The crate has the routes; `host.rs` answers what they ask of the rest of the
//! server, this file puts them on HTTP and arms the revocation retry.

mod host;

use std::net::IpAddr;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body as HttpBody;
use axum::extract::Request as HttpRequest;
use axum::http::{header, HeaderName, HeaderValue, StatusCode};
use axum::response::Response;
use axum::routing::any;
use axum::Router;
use topics_server_core::{Caller, Ctx, Role};
use topics_server_nodes::{delegated_authorization, Answer, Body, Call, Identity, Nodes};

use crate::App;

/// Bun's `maxRequestBodySize`: a run may carry its branch as a bundle.
const BODY_LIMIT: usize = 128 * 1024 * 1024;
/// The dispatcher's poll, which is what ticks the retry in Bun.
const RETRY_EVERY: Duration = Duration::from_secs(10);

pub fn install(app: &Arc<App>) {
    app.services.put(Nodes::new(Arc::new(host::NodeHost::new(app))));
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let nodes = app.services.get::<Nodes>();
    let paths = [
        "/api/nodes/capabilities",
        "/api/nodes/delegated-requests",
        "/api/nodes/delegated-requests/{id}",
        "/api/nodes/delegated-requests/{id}/approve",
        "/api/nodes/delegated-requests/{id}/deny",
        "/api/nodes/delegated-requests/{id}/claim",
        "/api/nodes/delegated-requests/{id}/ack",
        "/api/nodes/delegated-requests/{id}/owner-revoke",
        "/api/nodes/delegated-runs",
        "/api/nodes/delegated-runs/{id}",
        "/api/nodes/delegated-runs/{id}/bundle",
        "/api/nodes/delegated-runs/{id}/media",
        "/api/nodes/runs",
        "/api/nodes/runs/{id}",
        "/api/nodes/runs/{id}/bundle",
        "/api/nodes/runs/{id}/media",
        "/api/nodes/worktrees",
        "/api/nodes/worktrees/gc",
        "/api/nodes/worktree-policy",
    ];
    paths.into_iter().fold(Router::new(), |router, path| {
        let nodes = nodes.clone();
        router.route(path, any(move |ctx: Ctx, request: HttpRequest| answer(nodes.clone(), ctx, request)))
    })
}

pub fn start(app: &Arc<App>) {
    let nodes = app.services.get::<Nodes>();
    tokio::spawn(async move {
        let first = nodes.clone();
        let _ = tokio::task::spawn_blocking(move || first.tick_at_boot()).await;
        loop {
            tokio::time::sleep(RETRY_EVERY).await;
            let nodes = nodes.clone();
            let _ = tokio::task::spawn_blocking(move || nodes.tick()).await;
        }
    });
}

/// `ctx.requestIdentity(req)`.
fn identity(ctx: &Ctx, caller: &Caller, cookie: Option<&str>, capability: Option<&str>) -> Option<Identity> {
    let role = caller.role?;
    let owner = role == Role::Owner;
    // The core's caller does not carry the delegated credential the gate resolved:
    // a guest with no device is one, and the same query names it.
    let delegated = (!owner && caller.device.is_none())
        .then(|| ctx.db.read_blocking(|db| Ok(delegated_authorization(db, cookie, capability))).ok().flatten())
        .flatten();
    Some(Identity { owner, device_id: caller.device.clone(), delegated_authorization_id: delegated })
}

async fn answer(nodes: Arc<Nodes>, ctx: Ctx, request: HttpRequest) -> Response {
    let (parts, body) = request.into_parts();
    let Ok(body) = axum::body::to_bytes(body, BODY_LIMIT).await else { return plain(StatusCode::PAYLOAD_TOO_LARGE) };
    let headers: Vec<(String, String)> = parts
        .headers
        .iter()
        .filter_map(|(name, value)| Some((name.as_str().to_string(), value.to_str().ok()?.to_string())))
        .collect();
    let method = parts.method.as_str().to_string();
    let pathname = parts.uri.path().to_string();
    let query = parts.uri.query().map(str::to_string);
    let handled = tokio::task::spawn_blocking(move || {
        let header = |name: &str| headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str());
        let identity = identity(&ctx, &ctx.caller, header("cookie"), header("x-topics-delegated-capability"));
        let peer: Option<IpAddr> = Some(ctx.caller.address);
        let call = Call { method, pathname, query, headers, body: body.to_vec(), identity, peer, via_tunnel: ctx.caller.via_tunnel };
        nodes.handle(&call)
    })
    .await;
    match handled {
        Ok(answer) => respond(answer).await,
        Err(error) => {
            eprintln!("[nodes] the handler stopped: {error}");
            plain(StatusCode::INTERNAL_SERVER_ERROR)
        }
    }
}

fn plain(status: StatusCode) -> Response {
    let mut response = Response::new(HttpBody::empty());
    *response.status_mut() = status;
    response
}

async fn respond(answer: Answer) -> Response {
    let body = match answer.body {
        Body::Json(value) => HttpBody::from(topics_server_core::js::stringify(&value)),
        Body::Text(text) => HttpBody::from(text),
        Body::File(path) => match read_file(path).await {
            Some(bytes) => HttpBody::from(bytes),
            None => return plain(StatusCode::INTERNAL_SERVER_ERROR),
        },
        // Bun streams it; here it is read whole, then sent.
        Body::Git(args) => match tokio::process::Command::new("git").args(args).stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).output().await {
            Ok(out) if out.status.success() => HttpBody::from(out.stdout),
            _ => return plain(StatusCode::INTERNAL_SERVER_ERROR),
        },
    };
    let mut response = Response::new(body);
    *response.status_mut() = StatusCode::from_u16(answer.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    for (name, value) in answer.headers {
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(&value)) {
            response.headers_mut().append(name, value);
        }
    }
    response.headers_mut().entry(header::CONTENT_TYPE).or_insert(HeaderValue::from_static("application/octet-stream"));
    response
}

async fn read_file(path: PathBuf) -> Option<Vec<u8>> {
    tokio::fs::read(path).await.ok()
}
