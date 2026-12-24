//! `native/server-tasks-api` in the server without Bun: the task and board
//! routes, with every neighbour answered in `tasks_api/`.

use std::sync::Arc;

use axum::body::Body;
use axum::extract::Request;
use axum::http::{HeaderName, HeaderValue, StatusCode};
use axum::response::Response;
use axum::routing::{on, MethodFilter};
use axum::Router;
use serde_json::Value;
use topics_server_core::{Ctx, Reply, Role};
use topics_server_tasks_api::{Answer, Forward, Identity, PortError, TasksApi, NAMES, ROUTES};

use super::tasks::Board;
use crate::App;

mod board;
mod host;
mod identity;
mod service;

/// Bun's own limit on a request body.
const MAX_BODY: usize = 128 * 1024 * 1024;

/// Methods the routes do not serve on paths they own: Bun still answers them
/// (405 from the router, or its final 404), so they are not left to the 501.
const REFUSED: &[(&str, &str)] = &[
    ("POST", "/api/system/dispatch-capacity"),
    ("POST", "/api/dispatch/memory-queue"),
    ("POST", "/api/dispatch/brakes"),
    ("GET", "/api/dispatch/brakes/lift"),
];

/// What the port groups work with.
pub(crate) struct Env {
    pub app: Arc<App>,
}

impl Env {
    pub fn board(&self) -> Arc<Board> {
        self.app.services.get::<Board>()
    }
}

/// A neighbour nothing here can stand for yet: said, never guessed.
pub(crate) fn not_wired(what: &str) -> PortError {
    eprintln!("[tasks] not wired: {what}");
    PortError::new(format!("not wired: {what}"))
}

/// `args[i]`, `null` when the routes passed fewer.
pub(crate) fn arg(args: &[Value], i: usize) -> &Value {
    args.get(i).unwrap_or(&Value::Null)
}

fn call(env: &Env, name: &str, args: Vec<Value>) -> Answer {
    service::call(env, name, &args)
        .or_else(|| identity::call(env, name, &args))
        .or_else(|| board::call(env, name, &args))
        .or_else(|| host::call(env, name, &args))
        .unwrap_or_else(|| Err(not_wired(name)))
}

pub fn install(app: &Arc<App>) {
    debug_assert!(!NAMES.is_empty());
    let env = Env { app: app.clone() };
    let ports = Forward { call: move |name: &str, args: Vec<Value>| call(&env, name, args), db: app.ctx.db.clone() };
    app.services.put(Arc::new(TasksApi::new(Arc::new(ports))));
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let api = app.services.get::<TasksApi>();
    ROUTES.iter().chain(REFUSED).fold(Router::new(), |router, (method, path)| {
        let filter = match *method {
            "GET" => MethodFilter::GET,
            "POST" => MethodFilter::POST,
            "PUT" => MethodFilter::PUT,
            "PATCH" => MethodFilter::PATCH,
            _ => MethodFilter::DELETE,
        };
        let api = api.clone();
        router.route(path, on(filter, move |ctx: Ctx, req: Request| answer(api, ctx, req)))
    })
}

fn identity_of(ctx: &Ctx) -> Option<Identity> {
    // Only `guest` changes what the routes do.
    let role = if ctx.caller.role? == Role::Guest { "guest" } else { "owner" };
    Some(Identity { role: role.into(), device_id: ctx.caller.device.clone() })
}

/// `application/x-www-form-urlencoded`, as `URLSearchParams` reads a query.
fn query_pairs(query: &str) -> Vec<(String, String)> {
    fn decode(part: &str) -> String {
        let bytes = part.as_bytes();
        let mut out = Vec::with_capacity(bytes.len());
        let mut i = 0;
        while i < bytes.len() {
            let hex = |b: Option<&u8>| b.and_then(|b| (*b as char).to_digit(16));
            match (bytes[i], hex(bytes.get(i + 1)), hex(bytes.get(i + 2))) {
                (b'%', Some(h), Some(l)) => {
                    out.push((h * 16 + l) as u8);
                    i += 3;
                    continue;
                }
                (b'+', ..) => out.push(b' '),
                (b, ..) => out.push(b),
            }
            i += 1;
        }
        String::from_utf8_lossy(&out).into_owned()
    }
    query
        .split('&')
        .filter(|p| !p.is_empty())
        .map(|p| {
            let (k, v) = p.split_once('=').unwrap_or((p, ""));
            (decode(k), decode(v))
        })
        .collect()
}

async fn answer(api: Arc<TasksApi>, ctx: Ctx, req: Request) -> Response {
    let (head, body) = req.into_parts();
    let Ok(body) = axum::body::to_bytes(body, MAX_BODY).await else { return Reply::error(413, "Payload Too Large") };
    let asked = topics_server_tasks_api::Request {
        method: head.method.as_str().to_string(),
        path: head.uri.path().to_string(),
        query: query_pairs(head.uri.query().unwrap_or("")),
        headers: head.headers.iter().map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned())).collect(),
        body: body.to_vec(),
        identity: identity_of(&ctx),
    };
    // The database, git and the neighbours block: off the threads that move bytes.
    let Ok(outcome) = tokio::task::spawn_blocking(move || api.handle(&asked)).await else {
        return Reply::error(500, "Internal Server Error");
    };
    let Some(outcome) = outcome else { return not_found() };
    if !outcome.after.is_empty() {
        tokio::task::spawn_blocking(move || outcome.after.into_iter().for_each(|job| job()));
    }
    let mut response = Response::new(Body::from(outcome.reply.body));
    *response.status_mut() = StatusCode::from_u16(outcome.reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    for (name, value) in outcome.reply.headers {
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(&value)) {
            response.headers_mut().append(name, value);
        }
    }
    response
}

/// Bun's last answer, for what no router takes.
fn not_found() -> Response {
    let mut response = Response::new(Body::from("Not Found"));
    *response.status_mut() = StatusCode::NOT_FOUND;
    response.headers_mut().insert(axum::http::header::CONTENT_TYPE, HeaderValue::from_static("text/plain;charset=utf-8"));
    response
}

pub fn start(_app: &Arc<App>) {}
