//! `server/routes/permission.ts`, `topics-tool-response.ts` and the move grant:
//! where a CLI stops to wait for a person.

mod cards;
mod permission_ports;
pub(crate) mod ssh_landing;
pub(crate) use permission_ports::ask_reviewer;
pub(in crate::wire) use relay::owed_by_call;
pub(super) mod relay;
mod tool_response_ports;

use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path, Request};
use axum::http::{HeaderMap, Method, Uri};
use axum::response::Response;
use axum::routing::{delete, get, post};
use axum::Router;
use serde_json::{json, Value};
use topics_server_chat::external::chat_move::{has_move_grant, set_move_grant};
use topics_server_chat_api::approvals::{job_switch, permission, tool_response, Answer};
use topics_server_chat_api::ports::RequestInfo;
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::{Ctx, Reply};
use topics_server_shared::ports::{Clock, SystemClock};
use topics_server_shared::server::ask_user_bridge::AskUserBridge;
use topics_server_shared::server::command_permit::COMMAND_PERMITS;
use topics_server_shared::server::human_hold_events::HumanHoldEvents;

use crate::wire::chat_around::http::{answer, body_of, with_db};
use crate::wire::chat_around::person::Person;
use crate::App;

use permission_ports::Ports;

/// What a poll leg of a question does once it holds the answer.
#[cfg(test)]
pub(crate) fn answered_in_chat(app: &Arc<App>, ask_id: &str) {
    use topics_server_chat_api::ports::PermissionPorts;
    Ports::new(app, app.ctx.clone()).clear_routed_ask(ask_id);
}

fn info(method: &Method, uri: &Uri, headers: &HeaderMap, body: &Bytes) -> RequestInfo {
    RequestInfo {
        method: method.as_str().to_string(),
        target: uri.path_and_query().map(|p| p.as_str().to_string()).unwrap_or_default(),
        headers: headers.iter().filter_map(|(n, v)| Some((n.as_str().to_string(), v.to_str().ok()?.to_string()))).collect(),
        body: body.to_vec(),
    }
}

/// The route's answer, unless a neighbour it depends on was not there.
fn finish(ports: &Ports, answered: Answer, json: fn(u16, Value) -> Response) -> Response {
    match ports.host.failure() {
        Some((status, why)) => Reply::error(status, &why),
        None => json(answered.status, answered.body),
    }
}

/// `permission.ts` answers every refusal with `ctx.json`.
fn always_json(status: u16, body: Value) -> Response {
    Reply::json_status(status, body)
}

/// The permission router of the crate, which matches its own paths.
async fn permission_route(app: Arc<App>, ctx: Ctx, request: Request) -> Response {
    let (head, body) = request.into_parts();
    let Ok(body) = axum::body::to_bytes(body, 16 * 1024 * 1024).await else { return Reply::error(413, "body too large") };
    let path = head.uri.path();
    let ports = Ports::new(&app, ctx);
    let request = info(&head.method, &head.uri, &head.headers, &body);
    match permission::route(&ports, &request, path, &body_of(&body)).await {
        Ok(Some(answered)) => finish(&ports, answered, always_json),
        Ok(None) => Reply::error(404, "Not Found"),
        Err(thrown) => {
            eprintln!("[approvals] {path}: {thrown}");
            Reply::error(500, "Internal Server Error")
        }
    }
}

async fn tool_response_route(app: Arc<App>, ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let parsed = body_of(&body);
    let ports = Arc::new(Ports::new(&app, ctx));
    let request = info(&method, &uri, &headers, &body);
    let answered = tool_response::tool_response(ports.clone(), &request, &parsed).await;
    finish(&ports, answered, answer)
}

async fn approvable_cards(app: Arc<App>, ctx: Ctx, uri: Uri) -> Response {
    let query = uri.query().unwrap_or_default();
    let get = |name: &str| query_value(query, name);
    let (session_key, ids) = (get("sessionKey"), get("ids"));
    let ports = Ports::new(&app, ctx);
    let answered = tool_response::approvable_cards(&ports, session_key.as_deref(), ids.as_deref());
    finish(&ports, answered, answer)
}

async fn askable_jobs(app: Arc<App>, ctx: Ctx, uri: Uri) -> Response {
    let query = uri.query().unwrap_or_default();
    let get = |name: &str| query_value(query, name);
    let (session_key, tool, ids) = (get("sessionKey"), get("toolCallId"), get("ids"));
    let ports = Ports::new(&app, ctx);
    let answered = job_switch::askable_jobs(&ports, session_key.as_deref(), tool.as_deref(), ids.as_deref());
    finish(&ports, answered, answer)
}

/// A turn in another process spends the yes of a person on one command
/// (AGENT-PERMIT-01). It can only spend: nothing here grants. The chat is the one
/// the ticket was given to, never one the request names.
async fn take_command_permit(app: Arc<App>, ctx: Ctx, headers: HeaderMap, body: Bytes) -> Response {
    let said = |name: &str| headers.get(name).and_then(|v| v.to_str().ok()).map(str::to_string);
    if !Ports::new(&app, ctx).host.agent_auth_ok(said) {
        return Reply::error(401, "daemon token required");
    }
    let body = body_of(&body);
    let ticket = said("x-topics-turn-ticket").unwrap_or_default();
    let allowed = match (COMMAND_PERMITS.chat_of_turn(&ticket), &body["command"], &body["cwd"]) {
        (Some(session), Value::String(command), cwd @ (Value::Null | Value::String(_))) => ssh_landing::spend(&app, &session, command, cwd.as_str()).await == ssh_landing::Spent::Yes,
        _ => false,
    };
    Reply::json(json!({ "allowed": allowed }))
}

/// `url.searchParams.get`.
fn query_value(query: &str, name: &str) -> Option<String> {
    let decoded = |text: &str| {
        let text = text.replace('+', " ");
        let escaped = text.replace('/', "%2F");
        let found = topics_server_chat_around::utils::match_route(&format!("/{escaped}"), "/:v").ok().flatten();
        found.and_then(|m| m.get("v").and_then(Value::as_str).map(str::to_string)).unwrap_or(text)
    };
    query.split('&').map(|pair| pair.split_once('=').unwrap_or((pair, ""))).find(|(k, _)| decoded(k) == name).map(|(_, v)| decoded(v))
}

async fn read_move_grant(ctx: Ctx, Path(key): Path<String>) -> Response {
    with_db(&ctx, "move grant", move |db| Ok(Reply::json(json!({ "granted": has_move_grant(db, &key), "sessionKey": key })))).await
}

async fn write_move_grant(app: Arc<App>, ctx: Ctx, key: String, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let parsed = body_of(&body);
    let Some(granted) = parsed.get("granted").and_then(Value::as_bool) else { return Reply::json_status(400, json!({ "error": "granted (boolean) is required" })) };
    // Only the direction that concedes is the person's: taking a grant away is open to anyone.
    if granted {
        let person = Person::new(&app, &ctx);
        let asked = info(&method, &uri, &headers, &body);
        let allowed = tokio::task::block_in_place(|| {
            let ports = Ports::new(&app, ctx.clone());
            let bearer_or_token = |name: &str| headers.get(name).and_then(|v| v.to_str().ok()).map(str::to_string);
            !ports.host.agent_auth_ok(bearer_or_token) && person.verified(&asked.method, &asked.target, &headers, &asked.body)
        });
        if !allowed {
            return Reply::json_status(403, Person::only_body("letting a session move chats"));
        }
    }
    with_db(&ctx, "move grant", move |db| {
        set_move_grant(db, &key, granted, "human", &iso_time(now_ms())).map_err(|e| e.to_string())?;
        Ok(Reply::json(json!({ "granted": granted, "sessionKey": key })))
    })
    .await
}

/// The rendez-vous of `ask_user_question` and the relay of the answers whose
/// asker is gone: both live in the registry, one per process.
pub(super) fn install(app: &Arc<App>) {
    let clock: Arc<dyn Clock> = Arc::new(SystemClock);
    // The chat puts the hold events; without it the bridge keeps its own.
    let holds = app.services.find::<HumanHoldEvents>().unwrap_or_else(|| Arc::new(HumanHoldEvents::new(clock.clone())));
    app.services.put(Arc::new(AskUserBridge::new(clock, holds)));
    relay::install(app);
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let on = app.clone();
    let permissions = move |ctx: Ctx, request: Request| permission_route(on.clone(), ctx, request);
    let on = app.clone();
    let responses = move |ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes| tool_response_route(on.clone(), ctx, method, uri, headers, body);
    let on = app.clone();
    let cards = move |ctx: Ctx, uri: Uri| approvable_cards(on.clone(), ctx, uri);
    let on = app.clone();
    let jobs = move |ctx: Ctx, uri: Uri| askable_jobs(on.clone(), ctx, uri);
    let on = app.clone();
    let hosts = move |ctx: Ctx, uri: Uri| ssh_landing::command_hosts(on.clone(), ctx, uri);
    let on = app.clone();
    let permit = move |ctx: Ctx, headers: HeaderMap, body: Bytes| take_command_permit(on.clone(), ctx, headers, body);
    let on = app.clone();
    let grant = move |ctx: Ctx, Path(key): Path<String>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes| {
        write_move_grant(on.clone(), ctx, key, method, uri, headers, body)
    };
    Router::new()
        .route("/api/sessions/{sessionKey}/ask-user", post(permissions.clone()))
        .route("/api/sessions/{sessionKey}/permission", post(permissions.clone()))
        .route("/api/sessions/{sessionKey}/permission-response", post(permissions.clone()))
        .route("/api/tool-grants", get(permissions.clone()).post(permissions.clone()))
        .route("/api/tool-grants/{pattern}", delete(permissions))
        .route("/api/chat/tool-response", post(responses))
        .route("/api/chat/approvable-cards", get(cards))
        .route("/api/chat/askable-jobs", get(jobs))
        .route("/api/chat/command-hosts", get(hosts))
        .route("/api/chat/command-permit/take", post(permit))
        .route("/api/sessions/{sessionKey}/move-grant", get(read_move_grant).put(grant))
}

pub(super) fn start(app: &Arc<App>) {
    relay::start(app);
    let Some(bridge) = app.services.find::<AskUserBridge>() else { return };
    // The bridge owns no timer. An answer nobody collects expires into a message.
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(500)).await;
            if bridge.next_deadline().is_some_and(|due| due <= now_ms()) {
                let due = bridge.clone();
                if let Err(error) = tokio::task::spawn_blocking(move || due.run_due()).await {
                    eprintln!("[ask-user] timers: {error}");
                }
            }
        }
    });
}
