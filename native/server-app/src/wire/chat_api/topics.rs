//! Routes of `server/routes/topics.ts` that are about topics and their messages,
//! answered by `topics_server_chat_api::topics`.

pub(in crate::wire::chat_api) mod host;
mod extra;
#[cfg(test)]
mod name_tests;
mod ports;
mod respawn;
pub(crate) use respawn::{post_closed_work, post_owed_changes, refresh_and_say_change};
mod seed;
mod slash;
#[cfg(test)]
mod create_tests;

use std::sync::Arc;

use axum::body::{Body as AxumBody, Bytes};
use axum::extract::Request as AxumRequest;
use axum::http::{header, StatusCode};
use axum::response::Response;
use axum::routing::{delete, get, post};
use axum::Router;
use serde_json::{Map, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_shared::server::message_route::blocks_for_guest;
use topics_server_chat::external::archive_topic;
use topics_server_chat_api::topics::{dispatch, Answer, Body, Request};
use topics_server_core::{js, Caller, Ctx, Reply, Role};

use host::Host;

use crate::wire::mcp::TranscriptWriter;
use crate::App;

pub(in crate::wire::chat_api) use ports::provider_for;

/// The topic ports, for the routes of the sessions.
pub(in crate::wire::chat_api) fn ports(host: &Host) -> ports::Ports<'_> {
    ports::Ports(host)
}

/// `retirementConsequences.archiveTopic` (`server/boot/routers-first.ts`): the
/// archive the system makes, under a reason of its own. Blocking.
pub(crate) fn archive_for_system(app: &Arc<App>, topic_id: &str, reason: &'static str) -> Result<(), String> {
    let mut host = Host::new(app, app.ctx.clone());
    host.retirement_reason = reason;
    let done = archive_topic::archive_topic_fully(&&host, topic_id, &js::iso_time(js::now_ms()))?;
    if let Some(error) = done.purge_error {
        eprintln!("[archive] ui_state of {topic_id} not purged: {error}");
    }
    host.failure().map_or(Ok(()), |(_, why)| Err(why))
}

/// The writer of the transcript import, whose route is `server-mcp`'s.
pub(super) fn install(app: &Arc<App>) {
    // Weak: the registry lives inside the server it points to.
    let weak = Arc::downgrade(app);
    app.services.put(Arc::new(TranscriptWriter(Arc::new(move |key: &str, messages: Vec<Value>| {
        let app = weak.upgrade().ok_or("the server is closing")?;
        let host = Host::new(&app, app.ctx.clone());
        let rows: Vec<Map<String, Value>> = messages.into_iter().filter_map(|m| if let Value::Object(m) = m { Some(m) } else { None }).collect();
        let key = key.to_owned();
        host.thread_write(move |t| t.save_local_messages(&key, &rows));
        host.failure().map_or(Ok(()), |(_, why)| Err(why))
    }))));
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let seeding = app.clone();
    let app = app.clone();
    let serve = move |ctx: Ctx, req: AxumRequest| {
        let app = app.clone();
        async move { answer(app, ctx, req).await }
    };
    let mut router = Router::new();
    for path in [
        "/api/topics/streaming",
        "/api/topics/previews",
        "/api/slash-commands",
        "/api/slash-commands/{name}",
        "/api/topics/{id}/resumable-sessions",
        "/api/topics/{id}/messages",
        "/api/topics/{id}/messages/{messageId}",
        "/api/topics/{id}/changes",
        "/api/topics/{id}/changes/diff",
        "/api/unread",
    ] {
        router = router.route(path, get(serve.clone()));
    }
    for path in [
        "/api/topics/adopt-claude",
        "/api/topics/bulk-archive",
        "/api/topics/reorder",
        "/api/topics/{id}/link",
        "/api/topics/{id}/system-message",
        "/api/topics/{id}/preview",
        "/api/sessions/{sessionKey}/move-to-project",
        "/api/search",
        "/api/topics/{id}/auto-name",
    ] {
        router = router.route(path, post(serve.clone()));
    }
    if std::env::var("TOPICS_E2E").is_ok_and(|v| v == "1") {
        let app = seeding.clone();
        router = router.route("/api/test/seed-message", post(move |ctx: Ctx, body: Bytes| seed::seed(app.clone(), ctx, body)));
    }
    router
        .route("/api/topics", get(serve.clone()).post(serve.clone()))
        .route("/api/topics/{id}", get(serve.clone()).patch(serve.clone()).delete(serve.clone()))
        .route("/api/topics/{id}/link/{targetId}", delete(serve.clone()))
}

pub(super) fn start(_app: &Arc<App>) {}

/// The rows of a shared chat without the names, the folders and the rows of the
/// chats that are not shared with this guest (CHAT-AGENTMSG-02).
fn for_guest(db: &Connection, device: &str, mut answer: Answer) -> Answer {
    let Body::Json(body) = &mut answer.body else { return answer };
    let shared = crate::wire::hub::shared_with_guest(db, device);
    for row in body.get_mut("messages").and_then(Value::as_array_mut).into_iter().flatten() {
        if let Some(blocks) = row.get_mut("blocks").and_then(Value::as_array_mut) {
            *blocks = blocks_for_guest(blocks, &shared);
        }
    }
    answer
}

async fn answer(app: Arc<App>, ctx: Ctx, req: AxumRequest) -> Response {
    let (head, body) = req.into_parts();
    let Ok(body) = axum::body::to_bytes(body, 16 * 1024 * 1024).await else { return Reply::error(413, "body too large") };
    let request = read(&head, &body);
    // The thread of a chat is revalidated: whoever waits for an answer re-reads it every few seconds.
    let held = (request.method == "GET" && request.path.ends_with("/messages")).then(|| request.header("if-none-match").map(String::from));
    let guest = head.extensions.get::<Caller>().filter(|c| c.role == Some(Role::Guest)).map(|c| c.device.clone().unwrap_or_default());
    let done = tokio::task::spawn_blocking(move || {
        let host = Host::new(&app, ctx);
        let path = request.path.as_str();
        let extra = path.ends_with("/auto-name").then(|| extra::auto_name(&host, path));
        if let Some((status, body)) = extra {
            let answer = Answer { status, body: Body::Json(body) };
            return (Some(answer), host.failure());
        }
        let Some(db) = host.open_reader() else { return (None, host.failure()) };
        let answer = dispatch(&ports::Ports(&host), &db, &request).map_err(|e| e.to_string());
        let answer = match answer {
            Ok(answer) => answer.map(|a| match &guest {
                Some(device) => for_guest(&db, device, a),
                None => a,
            }),
            Err(why) => {
                host.fail(why);
                None
            }
        };
        (answer, host.failure())
    })
    .await;
    let slash = head.uri.path().starts_with("/api/slash-commands/");
    match done {
        Ok((_, Some((status, why)))) => Reply::error(status, &why),
        Ok((Some(Answer { status, body: Body::Json(body) }), None)) if slash && status >= 400 => Reply::error(status, body["error"].as_str().unwrap_or_default()),
        Ok((Some(Answer { status: 200, body: Body::Json(body) }), None)) if held.is_some() => Reply::conditional(&body, held.flatten().as_deref()),
        Ok((Some(answer), None)) => respond(answer),
        Ok((None, None)) => Reply::error(404, "Not found"),
        Err(error) => Reply::error(500, &error.to_string()),
    }
}

fn read(head: &axum::http::request::Parts, body: &Bytes) -> Request {
    let query = head.uri.query().map(|q| url_pairs(q)).unwrap_or_default();
    Request {
        method: head.method.to_string(),
        path: head.uri.path().to_string(),
        query,
        headers: head.headers.iter().filter_map(|(k, v)| Some((k.as_str().to_string(), v.to_str().ok()?.to_string()))).collect(),
        body: String::from_utf8_lossy(body).into_owned(),
    }
}

/// `URLSearchParams`: `+` is a space and a bad escape stays as it is.
pub(in crate::wire::chat_api) fn url_pairs(query: &str) -> Vec<(String, String)> {
    let decode = |part: &str| {
        let bytes = part.as_bytes();
        let mut out = Vec::with_capacity(bytes.len());
        let mut i = 0;
        while i < bytes.len() {
            let hex = |b: Option<&u8>| b.and_then(|b| (*b as char).to_digit(16));
            match (bytes[i], hex(bytes.get(i + 1)), hex(bytes.get(i + 2))) {
                (b'%', Some(high), Some(low)) => {
                    out.push((high * 16 + low) as u8);
                    i += 3;
                    continue;
                }
                (b'+', ..) => out.push(b' '),
                (byte, ..) => out.push(byte),
            }
            i += 1;
        }
        String::from_utf8_lossy(&out).into_owned()
    };
    query
        .split('&')
        .filter(|p| !p.is_empty())
        .map(|pair| {
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            (decode(k), decode(v))
        })
        .collect()
}

fn respond(answer: Answer) -> Response {
    match answer.body {
        Body::Json(value) => Reply::json_value(answer.status, &value),
        Body::Raw { headers, bytes } => {
            let mut response = Response::new(AxumBody::from(bytes));
            *response.status_mut() = StatusCode::from_u16(answer.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            for (name, value) in headers {
                if let (Ok(name), Ok(value)) = (name.parse::<header::HeaderName>(), value.parse::<header::HeaderValue>()) {
                    response.headers_mut().insert(name, value);
                }
            }
            response
        }
    }
}
