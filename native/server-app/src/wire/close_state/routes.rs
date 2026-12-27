//! `server/routes/close-state.ts`: the list every window reads once, the
//! agent's declaration and the hand-over of a chat's waits.

use std::sync::{Arc, Weak};

use axum::body::Bytes;
use axum::extract::Path;
use axum::response::Response;
use axum::routing::{delete, get, post, put};
use axum::Router;
use serde_json::{json, Value};
use topics_server_chat::checks::global_orchestrator_session::is_global_orchestrator_session;
use topics_server_core::{Ctx, Reply};

use super::declaration::Refused;
use super::CloseStates;
use crate::App;

/// Runs one request off the async threads and answers it as Bun does.
async fn answer(app: Weak<App>, status: u16, run: impl FnOnce(&CloseStates, &App) -> Result<Value, Refused> + Send + 'static) -> Response {
    let Some(app) = app.upgrade() else { return Reply::error(503, "the server is shutting down") };
    let done = tokio::task::spawn_blocking(move || run(&app.services.get::<CloseStates>(), &app)).await;
    match done {
        Ok(Ok(body)) => Reply::json_status(status, body),
        Ok(Err(Refused(status, code, words))) => Reply::json_status(status, json!({ "error": words, "code": code })),
        Err(error) => Reply::error(500, &error.to_string()),
    }
}

pub(in crate::wire) fn router(app: &Arc<App>) -> Router<Ctx> {
    let weak = Arc::downgrade(app);
    let (list, declare, hand, undo) = (weak.clone(), weak.clone(), weak.clone(), weak);
    Router::new()
        .route("/api/close-states", get(move || answer(list, 200, |states, app| states.all(app))))
        .route(
            "/api/sessions/{session_key}/close-state",
            put(move |ctx: Ctx, Path(session_key): Path<String>, body: Bytes| async move {
                let key = session_key.clone();
                let global = ctx.db.read(move |db| Ok(is_global_orchestrator_session(db, &key))).await.unwrap_or(false);
                if global {
                    return Reply::json_status(403, json!({ "error": "the global coordinator is never closed", "code": "orchestrator_topic_invariant" }));
                }
                let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                answer(declare, 200, move |states, app| states.declare(app, &session_key, &body)).await
            }),
        )
        .route(
            "/api/topics/{id}/close-handoff",
            post(move |Path(id): Path<String>, body: Bytes| async move {
                let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                let Some(to) = body["toTopicId"].as_str().filter(|t| !t.is_empty()).map(str::to_string) else {
                    return Reply::json_status(400, json!({ "error": "toTopicId required", "code": "invalid" }));
                };
                answer(hand, 201, move |states, app| states.hand_off(app, &id, &to)).await
            }),
        )
        .route(
            "/api/topics/{id}/close-handoff/{handoff_id}",
            delete(move |Path((id, handoff)): Path<(String, String)>| answer(undo, 200, move |states, app| states.undo_hand_off(app, &id, &handoff))),
        )
}
