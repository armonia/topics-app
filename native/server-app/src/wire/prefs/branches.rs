//! `server/routes/branches.ts`: switch the active branch under a parent, or
//! delete a message with everything under it. Both answer the active thread.
//! A guest never gets here: the gate refuses a guest that writes.

use std::sync::Arc;

use axum::extract::{Extension, Path, Request};
use axum::http::Method;
use axum::response::Response;
use axum::routing::any;
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::rusqlite::types::Value as SqlValue;
use topics_server_core::rusqlite::{params, Connection};
use topics_server_core::Ctx;
use topics_server_prompt::service::PromptService;
use topics_server_prompt::thread::{statements, LoadOpts, Thread, ThreadError};

use super::http;
use crate::App;

pub fn router() -> Router<Ctx> {
    // The parameter is named as the other `/api/messages/…` routes name it.
    Router::new()
        .route("/api/messages/{messageId}", any(remove))
        .route("/api/messages/{messageId}/switch-branch", any(switch))
}

/// A status and a message, or the thread.
type Outcome = Result<Vec<Value>, (u16, &'static str)>;

async fn run(app: &App, ctx: &Ctx, work: impl FnOnce(&Thread<'_>, &PromptService) -> Result<Outcome, ThreadError> + Send + 'static) -> Response {
    let Some(prompt) = app.services.find::<PromptService>() else { return http::not_wired("server-prompt::PromptService") };
    let done = ctx.db.write(move |db: &Connection| Ok(work(&prompt.thread(db), &prompt))).await;
    match done {
        Ok(Ok(Ok(messages))) => http::ok(json!({ "messages": messages })),
        Ok(Ok(Err((status, message)))) => http::error(status, message),
        Ok(Err(error)) => http::failed("branches", error),
        Err(error) => http::db_failed(error),
    }
}

/// The session of a message that exists, or the refusal.
fn session_of(thread: &Thread<'_>, id: &str) -> Result<Result<(Option<String>, String), (u16, &'static str)>, ThreadError> {
    let Some(message) = thread.get_message_by_id(id)? else { return Ok(Err((404, "message not found"))) };
    let Some(session) = thread.get_message_session_key(id)? else { return Ok(Err((404, "session not found"))) };
    let parent = message.get("parentId").and_then(Value::as_str).filter(|p| !p.is_empty()).map(str::to_string);
    Ok(Ok((parent, session)))
}

fn active(thread: &Thread<'_>, session: &str) -> Result<Outcome, ThreadError> {
    Ok(Ok(thread.load_active_thread(session, LoadOpts::default())?.into_iter().map(Value::Object).collect()))
}

async fn remove(Extension(app): Extension<Arc<App>>, ctx: Ctx, Path(id): Path<String>, method: Method) -> Response {
    if method != Method::DELETE {
        return http::unmatched().await;
    }
    run(&app, &ctx, move |thread, prompt| {
        let session = match session_of(thread, &id)? {
            Ok((_, session)) => session,
            Err(refusal) => return Ok(Err(refusal)),
        };
        if prompt.streams().is_streaming(&session).is_some() {
            return Ok(Err((409, "cannot delete while a response is streaming")));
        }
        thread.delete_message_subtree(&session, &id)?;
        active(thread, &session)
    })
    .await
}

/// The body value as `bun:sqlite` binds it; it throws on an object or an array.
fn bound(value: &Value) -> Result<SqlValue, ThreadError> {
    Ok(match value {
        Value::Null => SqlValue::Null,
        Value::Bool(b) => SqlValue::Integer(i64::from(*b)),
        Value::Number(n) => n.as_i64().map(SqlValue::Integer).unwrap_or_else(|| SqlValue::Real(n.as_f64().unwrap_or(f64::NAN))),
        Value::String(s) => SqlValue::Text(s.clone()),
        _ => return Err(ThreadError::Type("branchIndex cannot be bound".into())),
    })
}

async fn switch(Extension(app): Extension<Arc<App>>, ctx: Ctx, Path(id): Path<String>, request: Request) -> Response {
    if request.method() != Method::POST {
        return http::unmatched().await;
    }
    let (_, bytes) = match http::read(request, http::BODY_CAP).await {
        Ok(read) => read,
        Err(refusal) => return refusal,
    };
    let Some(index) = http::parse(&bytes).and_then(|body| body.get("branchIndex").cloned()) else { return http::error(400, "branchIndex required") };
    run(&app, &ctx, move |thread, _| {
        let (parent, session) = match session_of(thread, &id)? {
            Ok(found) => found,
            Err(refusal) => return Ok(Err(refusal)),
        };
        let index = bound(&index)?;
        match parent {
            // A root message: the active root branch.
            None => thread.db.execute(
                "INSERT OR REPLACE INTO active_branches (parent_id, session_key, active_branch_index) VALUES ('__root__', ?, ?)",
                params![session, index],
            )?,
            Some(parent) => thread.db.execute(statements::UPSERT_ACTIVE_BRANCH, params![parent, session, index])?,
        };
        active(thread, &session)
    })
    .await
}
