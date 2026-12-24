//! What the route files of this area share: answers, bodies and the chat behind a session key.

use axum::body::Bytes;
use axum::response::Response;
use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_core::{Ctx, Reply};

/// `errorResponse(404, ..)` when the body is only an error, `ctx.json(body, status)` otherwise.
pub(crate) fn answer(status: u16, body: Value) -> Response {
    let bare = body.as_object().is_some_and(|o| o.len() == 1 && o.contains_key("error"));
    match bare && status >= 400 {
        true => Reply::error(status, body["error"].as_str().unwrap_or_default()),
        false => Reply::json_status(status, body),
    }
}

/// `readJSON`: `Null` when the body is not JSON.
pub(crate) fn body_of(bytes: &Bytes) -> Value {
    serde_json::from_slice(bytes).unwrap_or(Value::Null)
}

/// What Bun's error handler answers when a route throws.
pub(crate) fn failed(what: &str, error: impl std::fmt::Display) -> Response {
    eprintln!("[chat-around] {what}: {error}");
    Reply::error(500, "Internal Server Error")
}

/// The topic of a session key, as the approval and goal routes read it.
pub(crate) fn topic_by_session_key(db: &Connection, session_key: &str) -> rusqlite::Result<Option<Value>> {
    db.query_row("SELECT id, name, autonomy_level FROM topics WHERE session_key = ?", [session_key], |r| {
        let mut topic = json!({ "id": r.get::<_, String>(0)?, "sessionKey": session_key });
        if let Some(name) = r.get::<_, Option<String>>(1)? {
            topic["name"] = name.into();
        }
        if let Some(level) = r.get::<_, Option<String>>(2)? {
            topic["autonomyLevel"] = level.into();
        }
        Ok(topic)
    })
    .optional()
}

/// Runs a route's database work off the async threads, with the one writer.
pub(crate) async fn with_db(ctx: &Ctx, what: &str, work: impl FnOnce(&Connection) -> Result<Response, String> + Send + 'static) -> Response {
    match ctx.db.write(move |db| Ok(work(db))).await {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => failed(what, error),
        Err(error) => failed(what, error),
    }
}
