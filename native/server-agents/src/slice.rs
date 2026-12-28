//! The hook into the Rust server: slice id `agents`, off unless it is named in
//! `rustSlices` or `TOPICS_RUST_SLICES`. The guard of the server keeps the gate,
//! `HEAD`, person signatures, CORS and compression.

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::Request as Asked;
use axum::http::{header, HeaderName};
use axum::response::Response;
use axum::routing::{on, MethodFilter};
use axum::Router;
use serde_json::Value;
use topics_server_core::{Ctx, Reply, Role, Slice};

use crate::links::for_request;
use crate::{Env, Request, Routes};

/// The largest body Bun takes, its default.
const MAX_BODY: usize = 128 * 1024 * 1024;

const GET: MethodFilter = MethodFilter::GET;
const POST: MethodFilter = MethodFilter::POST;

/// What [`Routes::answer`] claims. Another method of these paths is Bun's.
const CLAIMED: &[(MethodFilter, &str)] = &[
    (POST, "/api/stt/vuota"), // allow-italian: wire path
    (GET, "/api/mcp/gateway/settings"),
    (POST, "/api/skills/load"),
    (GET, "/api/providers/endpoints"),
    (GET, "/api/agent-channels"),
    (GET, "/api/agent-channels/card/{id}"),
    (GET, "/api/agent-channels/column"),
    (GET, "/api/agent-channels/conversation"),
    (GET, "/api/agent-channels/messages"),
    (GET, "/api/agent-channels/places"),
    (GET, "/api/agent-channels/activity"),
    (GET, "/api/agent-config"),
    (GET, "/api/agent-config/persona"),
    (GET, "/api/agent-permissions"),
    (GET, "/api/agent-permissions/stopped"),
    (GET, "/api/agents"),
    (POST, "/api/agents"),
];

pub struct Agents;

/// The checkout Bun runs from, as the front was told.
fn root() -> std::path::PathBuf {
    std::env::var_os("TOPICS_FRONT_ROOT").map(Into::into).or_else(|| std::env::current_dir().ok()).unwrap_or_default()
}

impl Slice for Agents {
    fn id(&self) -> &str {
        "agents"
    }

    fn router(&self) -> Router<Ctx> {
        let routes = Arc::new(Routes::new(Env::from_process(root())));
        CLAIMED.iter().fold(Router::new(), |router, (method, path)| {
            let routes = routes.clone();
            router.route(path, on(*method, move |ctx: Ctx, req: Asked| answer(routes, ctx, req)))
        })
    }
}

async fn answer(routes: Arc<Routes>, ctx: Ctx, req: Asked) -> Response {
    let (parts, body) = req.into_parts();
    let method = parts.method.as_str().to_string();
    // axum hands `HEAD` to a `GET` handler; the guard has already sent it to Bun.
    let body = if method == "GET" {
        Bytes::new()
    } else {
        match axum::body::to_bytes(body, MAX_BODY).await {
            Ok(body) => body,
            Err(_) => return Reply::error(413, "Payload Too Large"),
        }
    };
    let asked = parts.uri.path_and_query().map(|p| p.as_str().to_string()).unwrap_or_default();
    let links = match for_request(&ctx, parts.uri.path()).await {
        Ok(links) => links,
        Err(error) => {
            eprintln!("[agent-channels] {error}");
            return Reply::error(500, "Internal Server Error");
        }
    };
    let guest = ctx.caller.role == Some(Role::Guest);
    let answered = {
        let body = body.clone();
        // Files, SQLite and a subprocess: off the threads that move bytes.
        tokio::task::spawn_blocking(move || {
            let said = |name: HeaderName| parts.headers.get(name).and_then(|v| v.to_str().ok());
            routes.answer(&Request {
                method: parts.method.as_str(),
                path: parts.uri.path(),
                query: parts.uri.query(),
                authorization: said(header::AUTHORIZATION),
                daemon_token: said(HeaderName::from_static("x-daemon-token")),
                guest,
                user_agent: said(header::USER_AGENT),
                body: &body,
                links: &links,
            })
        })
        .await
    };
    match answered {
        Ok(Some(reply)) => reply,
        Ok(None) => ask_bun(&ctx, &method, &asked, &body).await,
        Err(error) => {
            eprintln!("[front] an agent route stopped: {error}");
            Reply::error(500, "Internal Server Error")
        }
    }
}

/// Where Bun would throw, its own JSON answer is passed on. What it says outside
/// JSON (the error page of an uncaught exception) is a bare 500 here.
async fn ask_bun(ctx: &Ctx, method: &str, path: &str, body: &[u8]) -> Response {
    let json = serde_json::from_slice::<Value>(body).unwrap_or(Value::Null);
    // A call without a body would not be the request that was asked.
    if method != "GET" && json.is_null() {
        return Reply::error(500, "Internal Server Error");
    }
    match ctx.bun.call(method, path, json).await {
        Ok(reply) if !reply.body.is_null() => Reply::json_status(reply.status, reply.body),
        Ok(_) => Reply::error(500, "Internal Server Error"),
        Err(error) => {
            eprintln!("[front] {method} {path}: {error}");
            Reply::error(500, "Internal Server Error")
        }
    }
}
