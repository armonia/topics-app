//! `native/server-tasks-api` in the server without Bun: the task and board
//! routes, with every neighbour answered in `tasks_api/`.

use std::sync::Arc;

use axum::body::Body;
use axum::extract::Request;
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::Response;
use axum::routing::{on, post, MethodFilter};
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::{Ctx, Reply, Role};
use topics_server_shared::server::abort_cause::STOP_CAUSE_HEADER;
use topics_server_tasks_api::{Answer, Forward, Identity, PortError, TasksApi, NAMES, ROUTES, REISSUE_HEADER};

use super::chat_around::person::Person;
use super::tasks::Board;
use crate::App;

mod board;
pub(crate) use board::{checks_refusal, queue_gate};
pub(in crate::wire) mod host;
mod identity;
pub(crate) use identity::{media_allowed, request_author};
use identity::signer::{carries_signature, PERSON_VERDICT_HEADER};
mod service;
pub(crate) use board::entry_ci::{Delivered, Settled, POLL as ENTRY_CI_POLL};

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

pub(in crate::wire::tasks_api) fn call(env: &Env, name: &str, args: Vec<Value>) -> Answer {
    service::call(env, name, &args)
        .or_else(|| identity::call(env, name, &args))
        .or_else(|| board::call(env, name, &args))
        .or_else(|| host::call(env, name, &args))
        .unwrap_or_else(|| Err(not_wired(name)))
}

/// Waits for the pull request CI of a delivery a node planted, as the door of review does.
pub(crate) fn wait_for_entry_ci(app: &Arc<App>, task_id: &str, delivered: &Delivered<'_>, run: super::review_ci::Read<'_>, poll: std::time::Duration) -> Settled {
    board::entry_ci::settled(&Env { app: app.clone() }, task_id, delivered, run, poll)
}

/// `publishCardBranch`: `Some` is why the delivery is refused.
pub(crate) fn publish_card_branch(app: &Arc<App>, task_id: &str) -> Result<Option<String>, String> {
    let answer = call(&Env { app: app.clone() }, "task_publish_branch", vec![json!(task_id)]);
    answer.map(|refusal| refusal.as_str().map(str::to_string)).map_err(|e| e.to_string())
}

pub fn install(app: &Arc<App>) {
    debug_assert!(!NAMES.is_empty());
    let env = Env { app: app.clone() };
    let ports = Forward { call: move |name: &str, args: Vec<Value>| call(&env, name, args), db: app.ctx.db.clone() };
    app.services.put(Arc::new(TasksApi::new(Arc::new(ports))));
    host::local_waits::install(app);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let api = app.services.get::<TasksApi>();
    let routes = if std::env::var("TOPICS_E2E").is_ok_and(|v| v == "1") {
        Router::new().route("/api/test/card-session", post(card_session))
    } else {
        Router::new()
    };
    ROUTES.iter().chain(REFUSED).fold(routes, |router, (method, path)| {
        let filter = match *method {
            "GET" => MethodFilter::GET,
            "POST" => MethodFilter::POST,
            "PUT" => MethodFilter::PUT,
            "PATCH" => MethodFilter::PATCH,
            _ => MethodFilter::DELETE,
        };
        let (app, api) = (app.clone(), api.clone());
        router.route(path, on(filter, move |ctx: Ctx, req: Request| answer(app, api, ctx, req)))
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

/// The headers of a request from outside. The stop cause is the server's own
/// word (`internalRequest` of `lib/abort-cause.ts`): it is dropped here, so that
/// only a request built in this process can carry one.
fn client_headers(headers: &HeaderMap) -> Vec<(String, String)> {
    headers
        .iter()
        .filter(|(name, _)| ![STOP_CAUSE_HEADER, REISSUE_HEADER, PERSON_VERDICT_HEADER].iter().any(|own| name.as_str().eq_ignore_ascii_case(own)))
        .map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned()))
        .collect()
}

/// Marks the PATCH a delivery sends back to this server: only a request built in
/// this process can carry it.
#[derive(Clone)]
pub(crate) struct ServerReissue;

async fn answer(app: Arc<App>, api: Arc<TasksApi>, ctx: Ctx, req: Request) -> Response {
    let (head, body) = req.into_parts();
    let Ok(body) = axum::body::to_bytes(body, MAX_BODY).await else { return Reply::error(413, "Payload Too Large") };
    let signed = carries_signature(&head.headers).then(|| (Person::new(&app, &ctx), head.uri.path_and_query().map_or("/", |t| t.as_str()).to_string(), head.headers.clone()));
    let mut asked = topics_server_tasks_api::Request {
        method: head.method.as_str().to_string(),
        path: head.uri.path().to_string(),
        query: query_pairs(head.uri.query().unwrap_or("")),
        headers: {
            let mut headers = client_headers(&head.headers);
            if head.extensions.get::<ServerReissue>().is_some() {
                headers.push((REISSUE_HEADER.to_string(), "1".to_string()));
            }
            headers
        },
        body: body.to_vec(),
        identity: identity_of(&ctx),
    };
    // The database, git and the neighbours block: off the threads that move bytes.
    let handled = tokio::task::spawn_blocking(move || {
        if let Some((person, target, headers)) = signed {
            let verdict = if person.verified(&asked.method, &target, &headers, &asked.body) { "1" } else { "0" };
            asked.headers.push((PERSON_VERDICT_HEADER.to_string(), verdict.to_string()));
        }
        api.handle(&asked)
    });
    let Ok(outcome) = handled.await else {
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
pub(super) fn not_found() -> Response {
    let mut response = Response::new(Body::from("Not Found"));
    *response.status_mut() = StatusCode::NOT_FOUND;
    response.headers_mut().insert(axum::http::header::CONTENT_TYPE, HeaderValue::from_static("text/plain;charset=utf-8"));
    response
}

/// `POST /api/test/card-session` (`routes/e2e.ts`): binds a card to a chat the
/// way the dispatcher does, which a spec cannot start. Only with `TOPICS_E2E=1`.
async fn card_session(ctx: Ctx, body: axum::body::Bytes) -> Response {
    let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let text = |key: &str| body.get(key).and_then(Value::as_str).filter(|v| !v.is_empty()).map(str::to_string);
    let (Some(task), Some(topic)) = (text("taskId"), text("topicId")) else {
        return Reply::json_status(400, json!({ "error": "taskId and topicId required" }));
    };
    let (model, chat) = (text("model"), topic.clone());
    let written = ctx
        .db
        .write(move |db| topics_server_tasks::rows::bind_chat(db, &task, &chat, model.as_deref()))
        .await;
    match written {
        Ok(_) => Reply::json(json!({ "ok": true, "sessionKey": format!("topic:{}", topic.chars().take(8).collect::<String>()) })),
        Err(error) => Reply::error(500, &error.to_string()),
    }
}

/// The waits of an earlier run (pull requests, local facts) are checked from boot, as in Bun,
/// not from the first board request.
pub fn start(app: &Arc<App>) {
    host::arm_pr_waits(app);
    host::local_waits::start(app);
}

#[cfg(test)]
mod answer_click_tests;
#[cfg(test)]
mod restart_answer_tests;
#[cfg(test)]
mod card_pr_wait_tests;
#[cfg(test)]
mod guest_level_tests;
#[cfg(all(test, unix))]
mod mail_wait_tests;
#[cfg(test)]
mod no_resume_tests;
#[cfg(test)]
mod other_board_tests;
#[cfg(test)]
pub(crate) mod owners_tests;
#[cfg(test)]
mod second_mail_wait_tests;
#[cfg(test)]
mod superseded_question_tests;
#[cfg(test)]
mod wired_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_client_cannot_say_why_a_turn_was_stopped() {
        let mut sent = HeaderMap::new();
        sent.insert("X-Topics-Stop-Cause", HeaderValue::from_static("superseded"));
        sent.insert(PERSON_VERDICT_HEADER, HeaderValue::from_static("1"));
        sent.insert("x-other", HeaderValue::from_static("kept"));
        assert_eq!(client_headers(&sent), vec![("x-other".to_string(), "kept".to_string())]);
    }
}
