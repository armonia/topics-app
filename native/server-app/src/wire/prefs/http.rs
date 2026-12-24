//! Requests and answers as the Bun routes read and write them.

use std::path::Path;

use axum::body::{Body, Bytes};
use axum::extract::Request;
use axum::http::{header, request::Parts, HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::Response;
use serde_json::{json, Value};
use topics_server_core::{js, Ctx, DbError, Reply};
use topics_server_prefs::person::{self, Facts, Verdict};

/// `ctx.json(data, status)`: never stored.
pub fn json(status: u16, value: Value) -> Response {
    Reply::json_status(status, value)
}

pub fn ok(value: Value) -> Response {
    json(200, value)
}

pub fn error(status: u16, message: &str) -> Response {
    json(status, json!({ "error": message }))
}

/// A neighbour that is not there yet: said, never guessed.
pub fn not_wired(what: &str) -> Response {
    eprintln!("[solo] not wired: {what}");
    json(501, json!({ "error": format!("not wired: {what}") }))
}

/// Bun's answer to an error nobody caught.
pub fn failed(what: &str, why: impl std::fmt::Display) -> Response {
    eprintln!("[prefs] {what}: {why}");
    error(500, "Internal Server Error")
}

pub fn db_failed(why: DbError) -> Response {
    failed("database", why)
}

pub fn refusal(status: u16, headers: &[(&'static str, &'static str)], body: String) -> Response {
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    for (name, value) in headers {
        response.headers_mut().insert(HeaderName::from_static(name), HeaderValue::from_static(value));
    }
    response
}

/// A method these routes do not answer: Bun's last word on it.
pub async fn unmatched() -> Response {
    let mut response = Response::new(Body::from("Not Found"));
    *response.status_mut() = StatusCode::NOT_FOUND;
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain;charset=utf-8"));
    response
}

pub fn no_content() -> Response {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::NO_CONTENT;
    response
}

/// The head and the body, at most `cap` bytes.
pub async fn read(request: Request, cap: usize) -> Result<(Parts, Bytes), Response> {
    let (parts, body) = request.into_parts();
    let declared = header_text(&parts.headers, header::CONTENT_LENGTH.as_str()).and_then(|v| v.parse::<usize>().ok());
    let too_long = || error(413, &format!("Body over {cap} bytes"));
    if declared.is_some_and(|n| n > cap) {
        return Err(too_long());
    }
    let bytes = axum::body::to_bytes(body, cap).await.map_err(|_| too_long())?;
    Ok((parts, bytes))
}

/// What `req.json()` of a route that takes a settings or a state reads at most.
pub const BODY_CAP: usize = 8 * 1024 * 1024;

pub fn parse(bytes: &[u8]) -> Option<Value> {
    serde_json::from_slice(bytes).ok()
}

/// JavaScript's truthiness of a parsed JSON value.
pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

pub fn header_text<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

pub fn stringify(value: &Value) -> String {
    js::stringify(value)
}

/// One of the credentials an agent carries.
fn agent_credential(headers: &HeaderMap) -> bool {
    ["authorization", "x-daemon-token", "x-gateway-token", "x-agent-token", "x-topics-session-token"]
        .iter()
        .any(|name| header_text(headers, name).is_some_and(|v| !v.trim().is_empty()))
}

/// `isVerifiedPerson`: 403 for who is not, 501 when only a signature could tell.
pub fn require_person(ctx: &Ctx, headers: &HeaderMap, what: &str, home: &Path) -> Result<(), Response> {
    let cookie = header_text(headers, "cookie").is_some_and(|c| c.split(';').any(|p| p.trim_start().starts_with("topics_device=")));
    let facts = Facts {
        origin_mark: header_text(headers, "x-topics-action-origin"),
        agent_credential: agent_credential(headers),
        paired_owner_device: cookie && ctx.caller.is_owner() && ctx.caller.device.is_some() && !ctx.caller.confined,
        passkey_header: headers.contains_key("x-topics-passkey"),
        signature_header: headers.contains_key("x-topics-person-signature"),
        signature_required: std::env::var("TOPICS_REQUIRE_PERSON_SIGNATURE").is_ok_and(|v| v == "1"),
        home,
    };
    match person::verdict(&facts) {
        Verdict::Person => Ok(()),
        Verdict::Unverifiable => Err(not_wired("server-shared::person_signature::verify")),
        Verdict::NotThePerson => {
            let link = std::env::var("TOPICS_RELAY_URL").ok().and_then(|raw| topics_server_prefs::js::http_base(&raw));
            let mut message = format!("{what} is a control on the agents: only the person can do it, from the Topics app. A request carrying an agent credential is refused");
            let mut body = json!({ "error": message, "code": "person_only" });
            if let Some(link) = link {
                message = format!("{message}. From a phone, open {link} and approve it with the passkey");
                body = json!({ "error": message, "code": "person_only", "link": link });
            }
            Err(json(403, body))
        }
    }
}
