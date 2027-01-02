//! `server/routes/goals.ts`: the goal of a chat and the questions pinned above it.

use std::sync::{Arc, OnceLock};

use axum::body::Bytes;
use axum::extract::Path;
use axum::response::Response;
use axum::routing::{delete, get, post, put};
use axum::Router;
use serde_json::{json, Value};
use topics_server_chat::api::open_questions::{self as questions, QuestionBody};
use topics_server_shared::shared::ask_class::{parse_person_ask_class, USER_ASK_REFUSAL};
use topics_server_shared::shared::ask_shape::chat_question_refusals;
use topics_server_chat::checks::global_orchestrator_session::{is_global_orchestrator_session, is_global_orchestrator_topic};
use topics_server_chat::ports::AskImages;
use topics_server_chat_around::goals::{self, js_trim, LoopUpdate};
use topics_server_core::rusqlite::Connection;
use topics_server_core::{card_questions, Ctx, Reply};

use super::torn_question::refused_once;
use super::http::{body_of, topic_by_session_key, with_db};
use crate::wire::tasks::Board;
use crate::App;

/// `MAX_QUESTION_IMAGES` of `shared/ask-images.ts`.
const MAX_IMAGES: usize = 4;

/// `shared/ask-images.ts`: non-empty strings, four at most.
pub(crate) struct Images;

impl AskImages for Images {
    fn clean_image_ref(&self, value: Option<&Value>) -> Option<String> {
        value.and_then(Value::as_str).map(js_trim).filter(|s| !s.is_empty()).map(str::to_string)
    }

    fn clean_image_refs(&self, value: Option<&Value>) -> Vec<String> {
        let list = value.and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
        list.iter().filter_map(|v| self.clean_image_ref(Some(v))).take(MAX_IMAGES).collect()
    }

    fn question_image_count(&self, images: &[String], options: &Value) -> usize {
        let mut seen: std::collections::HashSet<&str> = images.iter().map(String::as_str).filter(|s| !s.is_empty()).collect();
        seen.extend(options.as_array().into_iter().flatten().filter_map(|o| o["image"].as_str()).filter(|s| !s.is_empty()));
        seen.len()
    }
}

fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

type Done = Result<Response, String>;

fn text<E: std::fmt::Display>(error: E) -> String {
    error.to_string()
}

fn coordinator_denied() -> Response {
    Reply::json_status(403, json!({ "error": "the global coordinator cannot access generic topic goals", "code": "orchestrator_topic_invariant" }))
}

fn announce_goal(ctx: &Ctx, db: &Connection, topic: &str) -> Result<(), String> {
    let goal = goals::get_active_goal(db, topic).map_err(text)?;
    ctx.events.publish(json!({ "type": "goal:updated", "topicId": topic, "goal": goal }));
    Ok(())
}

/// The chat's list. The card that asks is drawn from the same row: `announce_card` sends it.
fn announce_questions(ctx: &Ctx, db: &Connection, topic: &str) -> Result<(), String> {
    let list = questions::list_open_questions(db, &Images, topic).map_err(text)?;
    ctx.events.publish(json!({ "type": "open-questions:updated", "topicId": topic, "questions": list }));
    Ok(())
}

/// The card that asks, as it is now. Read behind the write that changed its questions.
pub(crate) fn announce_card(app: &App, task_id: &str) {
    let Some(board) = app.services.find::<Board>() else { return };
    match board.read(|svc| svc.questions_changed(task_id)) {
        Ok(Some(card)) => app.ctx.events.publish(json!({ "type": "task:updated", "projectId": card.project_id, "task": card })),
        Ok(None) => {}
        Err(error) => eprintln!("[open-questions] card {task_id}: {}", error.message),
    }
}

/// The topic of the session, or the answer that refuses it.
fn session_topic(db: &Connection, session_key: &str, guarded_topic: bool) -> Result<Result<String, Response>, String> {
    if is_global_orchestrator_session(db, session_key) {
        return Ok(Err(coordinator_denied()));
    }
    let Some(topic) = topic_by_session_key(db, session_key).map_err(text)? else {
        return Ok(Err(Reply::error(404, "no topic for this session")));
    };
    let id = topic["id"].as_str().unwrap_or_default().to_string();
    if guarded_topic && is_global_orchestrator_topic(db, &id) {
        return Ok(Err(coordinator_denied()));
    }
    Ok(Ok(id))
}

/// `matchRoute` decodes the session key, and the route decodes it again.
pub(super) fn twice(session_key: String) -> String {
    let decoded = topics_server_chat_around::utils::match_route(&format!("/{session_key}"), "/:key");
    decoded.ok().flatten().and_then(|m| m.get("key").and_then(Value::as_str).map(str::to_string)).unwrap_or(session_key)
}

fn steps_of(body: &Value) -> Option<Vec<Value>> {
    let raw = body.get("steps")?.as_array()?;
    Some(raw.iter().map(|s| if let Value::String(content) = s { json!({ "content": content }) } else { s.clone() }).collect())
}

fn content_of(body: &Value) -> String {
    body.get("content").and_then(Value::as_str).map(js_trim).unwrap_or_default().to_string()
}

fn close(ctx: &Ctx, db: &Connection, topic: &str, body: &Value) -> Done {
    let Some(active) = goals::get_active_goal(db, topic).map_err(text)? else { return Ok(Reply::error(404, "no active goal")) };
    let status = if body["status"] == "achieved" { "achieved" } else { "abandoned" };
    let goal = goals::close_goal(db, active["id"].as_str().unwrap_or_default(), status, now()).map_err(text)?;
    announce_goal(ctx, db, topic)?;
    Ok(Reply::json(json!({ "goal": goal })))
}

fn history(db: &Connection, topic: &str) -> Done {
    Ok(Reply::json(json!({ "goal": goals::get_active_goal(db, topic).map_err(text)?, "history": goals::list_goals(db, topic).map_err(text)? })))
}

fn declare(ctx: &Ctx, db: &Connection, topic: &str, content: &str, created_by: &str) -> Done {
    let goal = goals::set_goal(db, topic, content, Some(created_by), now()).map_err(text)?;
    announce_goal(ctx, db, topic)?;
    Ok(Reply::json_status(201, json!({ "goal": goal })))
}

async fn all_questions(ctx: Ctx) -> Response {
    with_db(&ctx, "open questions", |db| Ok(Reply::json(json!({ "questions": questions::list_all_open_questions(db, &Images).map_err(text)? })))).await
}

async fn topic_questions(ctx: Ctx, Path(id): Path<String>) -> Response {
    with_db(&ctx, "open questions", move |db| Ok(Reply::json(json!({ "questions": questions::list_open_questions(db, &Images, &id).map_err(text)? })))).await
}

async fn session_questions(ctx: Ctx, Path(key): Path<String>) -> Response {
    with_db(&ctx, "open questions", move |db| {
        let topic = match session_topic(db, &twice(key), false)? {
            Ok(topic) => topic,
            Err(refused) => return Ok(refused),
        };
        Ok(Reply::json(json!({ "questions": questions::list_open_questions(db, &Images, &topic).map_err(text)? })))
    })
    .await
}

async fn pin_question(app: Arc<App>, ctx: Ctx, Path(key): Path<String>, bytes: Bytes) -> Response {
    let body = body_of(&bytes);
    let announced = ctx.clone();
    let asking = Arc::new(OnceLock::new());
    let asks = asking.clone();
    let answer = with_db(&ctx, "pin a question", move |db| {
        let topic = match session_topic(db, &twice(key), false)? {
            Ok(topic) => topic,
            Err(refused) => return Ok(refused),
        };
        let question = body.get("question").and_then(Value::as_str).map(js_trim).unwrap_or_default();
        if question.is_empty() {
            return Ok(Reply::error(400, "question required"));
        }
        // A question in a chat is read on its own hours later, with its risks and conditions: no length, only the forms
        // and the shape. The one sentence and what a yes does are the asker's to add; on a card the sentence is required
        // when the question does not open with one, for its row shows nothing else: refused once, then taken as it is.
        let card = card_questions::open_card_of_topic(db, &topic).map_err(text)?;
        let sent = |field: &str| body.get(field).filter(|v| !v.is_null());
        let asked = chat_question_refusals(question).into_iter().map(|reason| format!("question: {reason}"));
        let short = sent("short").and_then(|v| topics_server_tasks::short_refusal(v, true, question)).map(|reason| format!("short: {reason}"));
        let yes = sent("yes").and_then(|v| topics_server_tasks::sentence_refusal(v, topics_server_tasks::MAX_ASK_YES_CHARS)).map(|reason| format!("yes: {reason}"));
        let torn = card.as_ref().filter(|_| sent("short").is_none()).and_then(|card| refused_once(db, card, &topic, &[json!({ "question": question, "class": body["class"] })], true)).map(|reason| format!("question: {reason}"));
        let class = parse_person_ask_class(&body["class"]);
        let no_class = class.is_none().then(|| USER_ASK_REFUSAL.to_string());
        let refused: Vec<String> = no_class.into_iter().chain(asked).chain(torn).chain(short).chain(yes).collect();
        let Some(class) = class.filter(|_| refused.is_empty()) else { return Ok(Reply::error(400, &refused.join(" "))) };
        let line = |field: &str| body.get(field).and_then(Value::as_str).map(|v| js_trim(v).to_string());
        let extras = QuestionBody {
            class: Some(class),
            images: Images.clean_image_refs(body.get("images")),
            options: Value::Array(questions::normalize_options(&Images, &body["options"])),
            declared: false,
            short: line("short"),
            yes: line("yes"),
        };
        let options = extras.options.as_array().map(Vec::as_slice).unwrap_or_default();
        if let Some(refusal) = card.as_ref().and_then(|_| card_questions::card_question_refusal(options)) {
            return Ok(Reply::error(400, refusal));
        }
        let created = questions::ask_card_question(db, &Images, &topic, card.as_deref(), question, &extras).map_err(text)?;
        announce_questions(&announced, db, &topic)?;
        card.map(|card| asks.set(card));
        Ok(Reply::json_status(201, json!({ "question": created })))
    })
    .await;
    tell_board(app, &asking);
    answer
}

/// The board redraws the card whose questions changed.
fn tell_board(app: Arc<App>, card: &OnceLock<String>) {
    if let Some(card) = card.get().cloned() {
        tokio::task::spawn_blocking(move || announce_card(&app, &card));
    }
}

async fn withdraw_question(app: Arc<App>, ctx: Ctx, Path((key, qid)): Path<(String, String)>) -> Response {
    let announced = ctx.clone();
    let asking = Arc::new(OnceLock::new());
    let asked = asking.clone();
    let answer = with_db(&ctx, "withdraw a question", move |db| {
        let topic = match session_topic(db, &twice(key), false)? {
            Ok(topic) => topic,
            Err(refused) => return Ok(refused),
        };
        let Some(closed) = questions::close_open_question(db, &Images, &topic, &qid, "withdrawn").map_err(text)? else {
            return Ok(Reply::error(404, "no open question with this id: it was already answered or withdrawn, or the id is wrong"));
        };
        announce_questions(&announced, db, &topic)?;
        closed["taskId"].as_str().map(|card| asked.set(card.to_string()));
        Ok(Reply::json(json!({ "ok": true })))
    })
    .await;
    tell_board(app, &asking);
    answer
}

/// A route on `/api/topics/{id}/goal…`, refused on the coordinator's topic.
async fn on_topic(ctx: Ctx, id: String, what: &'static str, work: impl FnOnce(&Ctx, &Connection, &str) -> Done + Send + 'static) -> Response {
    let inner = ctx.clone();
    with_db(&ctx, what, move |db| {
        if is_global_orchestrator_topic(db, &id) {
            return Ok(coordinator_denied());
        }
        work(&inner, db, &id)
    })
    .await
}

async fn topic_goal(ctx: Ctx, Path(id): Path<String>) -> Response {
    on_topic(ctx, id, "goal", |_, db, topic| history(db, topic)).await
}

async fn declare_on_topic(ctx: Ctx, Path(id): Path<String>, bytes: Bytes) -> Response {
    let body = body_of(&bytes);
    on_topic(ctx, id, "declare a goal", move |ctx, db, topic| {
        let content = content_of(&body);
        if content.is_empty() {
            return Ok(Reply::error(400, "content required"));
        }
        declare(ctx, db, topic, &content, if body["createdBy"] == "agent" { "agent" } else { "human" })
    })
    .await
}

async fn close_on_topic(ctx: Ctx, Path(id): Path<String>, bytes: Bytes) -> Response {
    let body = body_of(&bytes);
    on_topic(ctx, id, "close a goal", move |ctx, db, topic| close(ctx, db, topic, &body)).await
}

async fn goal_loop(ctx: Ctx, Path(id): Path<String>, bytes: Bytes) -> Response {
    let running = body_of(&bytes)["state"] == "running";
    on_topic(ctx, id, "goal loop", move |ctx, db, topic| {
        let Some(active) = goals::get_active_goal(db, topic).map_err(text)? else { return Ok(Reply::error(404, "no active goal")) };
        // Restarting zeroes the counters.
        let zero = running.then_some(0);
        let update = LoopUpdate { state: Some(if running { "running" } else { "stopped" }.into()), continuations: zero, idle_turns: zero };
        let goal = goals::set_goal_loop(db, active["id"].as_str().unwrap_or_default(), &update).map_err(text)?;
        announce_goal(ctx, db, topic)?;
        Ok(Reply::json(json!({ "goal": goal })))
    })
    .await
}

/// A route addressed by the session key.
async fn on_session(ctx: Ctx, key: String, what: &'static str, work: impl FnOnce(&Ctx, &Connection, &str) -> Done + Send + 'static) -> Response {
    let inner = ctx.clone();
    with_db(&ctx, what, move |db| match session_topic(db, &twice(key), true)? {
        Ok(topic) => work(&inner, db, &topic),
        Err(refused) => Ok(refused),
    })
    .await
}

async fn session_goal(ctx: Ctx, Path(key): Path<String>) -> Response {
    on_session(ctx, key, "goal", |_, db, topic| history(db, topic)).await
}

async fn declare_on_session(ctx: Ctx, Path(key): Path<String>, bytes: Bytes) -> Response {
    let body = body_of(&bytes);
    on_session(ctx, key, "declare a goal", move |ctx, db, topic| {
        let content = content_of(&body);
        if content.is_empty() {
            return Ok(Reply::error(400, "content required"));
        }
        // A goal the person declared is never overwritten by an agent.
        if let Some(active) = goals::get_active_goal(db, topic).map_err(text)? {
            let current = active["content"].as_str().unwrap_or_default();
            if active["createdBy"] == "human" {
                return Ok(Reply::error(409, &format!("a goal declared by the person is active («{current}»): only they can replace it. Plan inside it with update_goal_steps, or close it with close_goal when it is met.")));
            }
            if current == content {
                return Ok(Reply::json(json!({ "goal": active })));
            }
        }
        declare(ctx, db, topic, &content, "agent")
    })
    .await
}

async fn close_on_session(ctx: Ctx, Path(key): Path<String>, bytes: Bytes) -> Response {
    let body = body_of(&bytes);
    on_session(ctx, key, "close a goal", move |ctx, db, topic| close(ctx, db, topic, &body)).await
}

async fn session_steps(ctx: Ctx, Path(key): Path<String>, bytes: Bytes) -> Response {
    let body = body_of(&bytes);
    on_session(ctx, key, "goal steps", move |ctx, db, topic| {
        let Some(active) = goals::get_active_goal(db, topic).map_err(text)? else { return Ok(Reply::error(404, "no active goal")) };
        let Some(steps) = steps_of(&body) else { return Ok(Reply::error(400, "steps array required")) };
        let id = active["id"].as_str().unwrap_or_default();
        goals::replace_steps(db, id, &steps, now()).map_err(text)?;
        announce_goal(ctx, db, topic)?;
        Ok(Reply::json(json!({ "goal": goals::get_goal(db, id).map_err(text)? })))
    })
    .await
}

/// A route on `/api/goals/{id}/…`: the goal first, then its topic's right to be touched.
async fn on_goal(ctx: Ctx, id: String, what: &'static str, work: impl FnOnce(&Ctx, &Connection, &str, &str) -> Done + Send + 'static) -> Response {
    let inner = ctx.clone();
    with_db(&ctx, what, move |db| {
        let Some(existing) = goals::get_goal(db, &id).map_err(text)? else { return Ok(Reply::error(404, "goal not found")) };
        let topic = existing["topicId"].as_str().unwrap_or_default().to_string();
        if is_global_orchestrator_topic(db, &topic) {
            return Ok(coordinator_denied());
        }
        work(&inner, db, &id, &topic)
    })
    .await
}

async fn reopen(ctx: Ctx, Path(id): Path<String>) -> Response {
    on_goal(ctx, id, "reopen a goal", |ctx, db, id, topic| {
        let goal = goals::reopen_goal(db, id, now()).map_err(text)?;
        announce_goal(ctx, db, topic)?;
        Ok(Reply::json(json!({ "goal": goal })))
    })
    .await
}

async fn promote(ctx: Ctx, Path(id): Path<String>) -> Response {
    on_goal(ctx, id, "promote a goal", |ctx, db, id, topic| {
        let goal = goals::promote_goal(db, id).map_err(text)?;
        announce_goal(ctx, db, topic)?;
        Ok(Reply::json(json!({ "goal": goal })))
    })
    .await
}

async fn steps_by_goal(ctx: Ctx, Path(id): Path<String>, bytes: Bytes) -> Response {
    let body = body_of(&bytes);
    on_goal(ctx, id, "goal steps", move |ctx, db, id, topic| {
        let Some(steps) = steps_of(&body) else { return Ok(Reply::error(400, "steps array required")) };
        goals::replace_steps(db, id, &steps, now()).map_err(text)?;
        announce_goal(ctx, db, topic)?;
        Ok(Reply::json(json!({ "goal": goals::get_goal(db, id).map_err(text)? })))
    })
    .await
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let (pins, withdraws) = (app.clone(), app.clone());
    Router::new()
        .route("/api/open-questions", get(all_questions))
        .route("/api/topics/{id}/open-questions", get(topic_questions))
        .route("/api/sessions/{sessionKey}/open-questions", get(session_questions).post(move |ctx, key, bytes| pin_question(pins.clone(), ctx, key, bytes)))
        .route("/api/sessions/{sessionKey}/open-questions/{qid}", delete(move |ctx, path| withdraw_question(withdraws.clone(), ctx, path)))
        .route("/api/topics/{id}/goal", get(topic_goal).put(declare_on_topic).delete(close_on_topic))
        .route("/api/topics/{id}/goal/loop", post(goal_loop))
        .route("/api/sessions/{sessionKey}/goal", get(session_goal).put(declare_on_session).delete(close_on_session))
        .route("/api/sessions/{sessionKey}/goal/steps", put(session_steps))
        .route("/api/goals/{id}/reopen", post(reopen))
        .route("/api/goals/{id}/promote", post(promote))
        .route("/api/goals/{id}/steps", put(steps_by_goal))
}
