//! The states of a card that only a dispatched agent or a landing writes, set
//! through the same services production writes them with.

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::Path;
use axum::response::Response;
use axum::routing::post;
use axum::{Extension, Router};
use serde_json::{json, Value};
use topics_server_capacity::api::{BlockSignal, CloudRefusal};
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::{Ctx, Reply};
use topics_server_landing::api::LandingState;
use topics_server_landing::ports::DiffStat;
use topics_server_landing::records::SystemDelivery;
use topics_server_native_agent::subagent::parse_iso;
use topics_server_tasks::side::runs::attempts::{self, BindAttemptPatch, FinishAttemptPatch};
use topics_server_tasks::{AddCommentArgs, TaskError};

use super::{body_of, refuse, text};
use crate::wire::tasks::Board;
use crate::App;

type Wired = Extension<Arc<App>>;
type Answer = Result<Value, (u16, String)>;

pub(super) fn router() -> Router<Ctx> {
    Router::new()
        .route("/api/test/scheduled-cards/advance", post(advance))
        .route("/api/test/tasks/{task_id}/{verb}", post(card_verb))
}

async fn advance(Extension(app): Wired, body: Bytes) -> Response {
    let now = match body_of(&body).get("now") {
        Some(Value::Null) => Some(None),
        Some(Value::String(at)) => parse_iso(at).map(Some),
        _ => None,
    };
    let Some(now) = now else { return refuse(400, "now must be an ISO date or null") };
    let reset = now.is_none();
    let ticked = tokio::task::spawn_blocking(move || crate::wire::metering::test_advance(&app, now)).await;
    match ticked {
        Ok(Some(_)) if reset => Reply::json(json!({ "ok": true, "reset": true })),
        Ok(Some(result)) => Reply::json(json!({ "ok": true, "created": result.created, "skipped": result.skipped, "started": result.started })),
        _ => refuse(500, "not wired: the scheduler"),
    }
}

async fn card_verb(Extension(app): Wired, Path((task, verb)): Path<(String, String)>, body: Bytes) -> Response {
    let body = body_of(&body);
    let answer = tokio::task::spawn_blocking(move || {
        let board = app.services.find::<Board>().ok_or((500, "not wired: the board".to_string()))?;
        let answer = match verb.as_str() {
            "anchored-comment" => anchored_comment(&app, &board, task, &body),
            "bind-topic" => bind_topic(&board, task, &body),
            "dispatch-gate" => dispatch_gate(&app, &board, task, &body),
            "dispatch-state" => dispatch_state(&board, task, &body),
            "delivery" => delivery(&board, &task, &body).map(|()| json!({ "ok": true })),
            "landing" => landing(&board, task, &body),
            "review-at" => review_at(&board, task, &body),
            "checks" => checks(&board, task, &body),
            "system-delivery" => system_delivery(&board, &task, &body),
            "attempts" => seed_attempts(&board, task, &body),
            _ => return Ok(None),
        };
        answer.map(Some)
    })
    .await
    .unwrap_or_else(|e| Err((500, e.to_string())));
    match answer {
        Ok(Some(value)) => Reply::json(value),
        Ok(None) => crate::wire::tasks_api::not_found(),
        Err((status, error)) => refuse(status, &error),
    }
}

/// A refusal of the card service is a 400 with its sentence.
fn refused(error: TaskError) -> (u16, String) {
    (400, error.message)
}

fn database(error: impl std::fmt::Display) -> TaskError {
    TaskError::new("database", error.to_string())
}

fn anchored_comment(app: &App, board: &Arc<Board>, task: String, body: &Value) -> Answer {
    let (Some(content), Some(message)) = (text(body, "content"), text(body, "messageId")) else {
        return Err((400, "content and messageId required".into()));
    };
    let args = AddCommentArgs {
        task_id: task.clone(),
        author: text(body, "author").unwrap_or_else(|| "agent".into()),
        content,
        message_id: Some(message),
        kind: text(body, "kind"),
        agent_note: body["agentNote"].as_bool(),
        ..Default::default()
    };
    let comment = board.write(move |svc| svc.add_comment(&args)).map_err(refused)?;
    // Said to every window, as the real `comment_task` does: an open card reads
    // itself again on this frame alone.
    let card = card_of(board, &task)?;
    app.ctx.events.publish(json!({ "type": "task:updated", "projectId": card["projectId"], "task": card }));
    Ok(json!({ "ok": true, "comment": comment }))
}

fn bind_topic(board: &Arc<Board>, task: String, body: &Value) -> Answer {
    let Some(topic) = text(body, "topicId") else { return Err((400, "topicId required".into())) };
    let state = body.get("dispatchState").cloned();
    let card = board
        .write(move |svc| {
            let card = svc.bind_topic(&task, &topic, false, false)?;
            match state {
                Some(state) => svc.set_dispatch_state(&task, state.as_str(), None),
                None => Ok(card),
            }
        })
        .map_err(refused)?;
    Ok(json!({ "ok": true, "task": card }))
}

fn dispatch_gate(app: &App, board: &Arc<Board>, task: String, body: &Value) -> Answer {
    let attempts = body["attempts"].as_i64();
    let minutes = body.get("deferMinutes").filter(|m| m.is_number()).cloned();
    let reason = body["deferReason"].as_str().unwrap_or("attesa dichiarata da un test").to_string(); // allow-italian: Bun's default wait reason, shown on the card
    let id = task.clone();
    if let Some(attempts) = attempts {
        let set = "UPDATE tasks SET dispatch_attempts = ?1 WHERE id = ?2";
        board.write(move |svc| svc.db.execute(set, (attempts, &id)).map_err(database)).map_err(refused)?;
    }
    if let Some(minutes) = minutes {
        board.defer_for_wait(&json!({ "taskId": task, "reason": reason, "minutes": minutes })).map_err(refused)?;
    }
    // The hold the overflow round writes when every cloud account is refused the repository.
    if let (Some(repo), Some(until)) = (text(&body["cloudRefusal"], "repo"), text(&body["cloudRefusal"], "until")) {
        if let Some(signal) = app.services.find::<BlockSignal>() {
            signal.set_cloud_refusal(&task, Some(CloudRefusal { repo, until }));
        }
    }
    match board.read(|svc| svc.get(&task, None)).map_err(refused)? {
        Some(detail) => Ok(json!({ "ok": true, "task": detail.task })),
        None => Err((404, "task_not_found".into())),
    }
}

fn dispatch_state(board: &Arc<Board>, task: String, body: &Value) -> Answer {
    let state = body["state"].as_str().map(str::to_string);
    let error = body.get("error").map(|e| e.as_str().map(str::to_string));
    let card = board
        .write(move |svc| svc.set_dispatch_state(&task, state.as_deref(), error.as_ref().map(|e| e.as_deref())))
        .map_err(refused)?;
    Ok(json!({ "ok": true, "task": card }))
}

/// The delivery as a real one writes it; a card that is not there writes nothing.
fn delivery(board: &Arc<Board>, task: &str, body: &Value) -> Result<(), (u16, String)> {
    let stat = body["filesChanged"].as_i64().map(|files| DiffStat {
        files,
        insertions: body["insertions"].as_i64().unwrap_or(0),
        deletions: body["deletions"].as_i64().unwrap_or(0),
    });
    crate::wire::landing::record_delivery(board, task, body["branch"].as_str(), body["commit"].as_str(), stat).map_err(|e| (400, e))
}

fn card_of(board: &Arc<Board>, task: &str) -> Result<Value, (u16, String)> {
    let detail = board.read(|svc| svc.get(task, None)).map_err(refused)?;
    Ok(detail.map_or(Value::Null, |d| json!(d.task)))
}

fn landing(board: &Arc<Board>, task: String, body: &Value) -> Answer {
    let state = match &body["state"] {
        Value::Null => None,
        Value::String(s) if s == "landed" => Some(LandingState::Landed),
        Value::String(s) if s == "unlanded" => Some(LandingState::Unlanded),
        Value::String(s) if s == "unverifiable" => Some(LandingState::Unverifiable),
        _ => return Err((400, "state must be landed | unlanded | unverifiable | null".into())),
    };
    // A new delivery drops the verdict of the one before: the state goes after.
    delivery(board, &task, body)?;
    if let Some(state) = state {
        crate::wire::landing::record_landing_state(board, &task, state, &iso_time(now_ms())).map_err(|e| (400, e))?;
    }
    Ok(json!({ "ok": true, "task": card_of(board, &task)? }))
}

fn review_at(board: &Arc<Board>, task: String, body: &Value) -> Answer {
    let Some(at) = text(body, "at").filter(|at| parse_iso(at).is_some()) else { return Err((400, "at must be an ISO date".into())) };
    board
        .write(move |svc| svc.db.execute("UPDATE tasks SET review_at = ?1 WHERE id = ?2", (at, task)).map_err(database))
        .map_err(refused)?;
    Ok(json!({ "ok": true }))
}

fn checks(board: &Arc<Board>, task: String, body: &Value) -> Answer {
    let state = match body["state"].as_str() {
        Some(state @ ("running" | "pass" | "fail")) => state.to_string(),
        _ => return Err((400, "state must be running | pass | fail".into())),
    };
    let args = json!({ "taskId": task, "state": state, "commit": null, "runs": null });
    let card = board.write(move |svc| svc.record_checks(&args)).map_err(refused)?;
    Ok(json!({ "ok": true, "task": card }))
}

fn system_delivery(board: &Arc<Board>, task: &str, body: &Value) -> Answer {
    let cause = body["cause"].as_str().unwrap_or("retries_exhausted");
    if !matches!(cause, "retries_exhausted" | "model_refused" | "fanout") {
        return Err((400, "cause must be retries_exhausted | model_refused | fanout".into()));
    }
    let delivery = SystemDelivery {
        task_id: task,
        reason: body["reason"].as_str().unwrap_or(""),
        cause: Some(cause),
        next_move: None,
        uncommitted_files: None,
        message_id: None,
        quiet_reason: false,
        delivered_tip: None,
    };
    let card = crate::wire::landing::deliver_to_review_by_system(board, &delivery).map_err(|e| (400, e))?;
    Ok(json!({ "ok": true, "task": card }))
}

/// The attempts of a fan-out, through their store.
fn seed_attempts(board: &Arc<Board>, task: String, body: &Value) -> Answer {
    let Some(seeds) = body["attempts"].as_array().filter(|a| !a.is_empty()).cloned() else {
        return Err((400, "attempts required".into()));
    };
    let ports = board.clone();
    let rows = board
        .write(move |svc| {
            attempts::clear(svc.db, &task).map_err(database)?;
            for (i, seed) in seeds.iter().enumerate() {
                let index = seed["idx"].as_i64().unwrap_or(i as i64 + 1);
                let row = attempts::create(svc.db, &*ports, &task, index, seed["model"].as_str()).map_err(database)?;
                let Some(row) = row else { continue };
                let field = |key: &str| seed[key].as_str().map(str::to_string);
                let bound = BindAttemptPatch { topic_id: Some(field("topicId")), worktree_id: Some(field("worktreeId")), branch: Some(field("branch")), model: None };
                attempts::bind(svc.db, &*ports, &row.id, &bound).map_err(database)?;
                // `running` is an attempt still alive: it is not finished.
                let Some(state) = seed["state"].as_str().filter(|s| !s.is_empty() && *s != "running") else { continue };
                let count = |key: &str| seed[key].as_i64();
                let finished = FinishAttemptPatch {
                    state: if state == "failed" { "failed" } else { "delivered" }.into(),
                    commit: field("commit"),
                    files_changed: count("filesChanged"),
                    insertions: count("insertions"),
                    deletions: count("deletions"),
                    summary: field("summary"),
                    error: field("error"),
                    agent_ms: None,
                    agent_tokens: None,
                };
                attempts::finish(svc.db, &*ports, &row.id, &finished).map_err(database)?;
            }
            attempts::list(svc.db, &task).map_err(database)
        })
        .map_err(refused)?;
    Ok(json!({ "ok": true, "attempts": rows }))
}
