//! The [`AnswerRelay`] of `server-chat-around` on this server
//! (`server/routes/topics.ts`, `server/lib/owed-answers.ts`): put in the
//! registry here, taken from it by the chat route.

use std::collections::HashMap;
use std::future::Future;
use std::pin::pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::task::{Context, Waker};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::runtime::Handle;
use tokio::task::JoinHandle;
use topics_server_chat::api::{TurnEnded, TurnLedger, TurnSource};
use topics_server_chat::resume::question_outlives_asker::{self as outlives, AskRow};
use topics_server_chat_around::answer_relay::{owed_answer_of, AnswerRelay, Carry, OwedAnswer};
use topics_server_chat_around::ports::{PortFuture, QuestionText, RelayHost, RouteReply};
use topics_server_core::js::now_ms;
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::rusqlite::{OptionalExtension, Transaction, TransactionBehavior};
use topics_server_prompt::service::PromptService;
use topics_server_system_around::integrations::owed_answers;
use topics_server_system_around::integrations::ports::AnswerRows;

use crate::wire::chat::route;
use crate::App;

struct Relay {
    /// Weak: the registry holds the relay, which holds this.
    app: Weak<App>,
    runtime: Handle,
    timers: Arc<Mutex<HashMap<u64, JoinHandle<()>>>>,
    next: AtomicU64,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

/// Did the text reach the thread as a message of the person?
async fn written(app: &Arc<App>, session_key: &str, content: &str) -> bool {
    let (key, content) = (session_key.to_string(), content.to_string());
    let found = app.ctx.db.read(move |db| {
        db.query_row("SELECT 1 FROM messages WHERE session_key = ? AND role = 'user' AND content = ? LIMIT 1", [&key, &content], |_| Ok(())).optional()
    });
    found.await.ok().flatten().is_some()
}

async fn post(app: Weak<App>, body: Value) -> Result<Option<RouteReply>, String> {
    let app = app.upgrade().ok_or("the server is closing")?;
    let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
    let session = text(&body["sessionKey"]);
    let tool = text(&body["questionAnswer"]["toolCallId"]);
    let content = text(&body["messages"][0]["content"]);
    let response = route::post(&app, "/api/chat", body.to_string()).await?;
    let status = response.status().as_u16();
    let success = response.status().is_success();
    let mut stream = response.into_body();
    if success {
        // Draining lets the turn run to its end.
        tokio::spawn(async move {
            if let Err(error) = route::drain(stream).await {
                eprintln!("[answer-relay] {error}");
            }
        });
        // The route claims the answer before it answers. One that wrote the
        // message without claiming it would be sent the same answer at every
        // turn end: it is taken here, once the row is in the thread.
        if written(&app, &session, &content).await {
            if let Some(relay) = app.services.find::<AnswerRelay>() {
                if let Some(carry) = relay.claim(&session, &tool) {
                    eprintln!("[answer-relay] {session} {tool}: written by a chat route that did not claim it");
                    relay.heard(&carry);
                }
            }
        }
        return Ok(Some(RouteReply { status, code: None }));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = route::next_chunk(&mut stream).await? {
        bytes.extend(chunk);
        if bytes.len() > 1 << 16 {
            break;
        }
    }
    let code = serde_json::from_slice::<Value>(&bytes).ok().and_then(|v| v["code"].as_str().map(str::to_string));
    Ok(Some(RouteReply { status, code }))
}

impl RelayHost for Relay {
    /// A stream, or a turn of before the restart still being adopted.
    fn is_busy(&self, session_key: &str) -> bool {
        let Some(app) = self.app.upgrade() else { return true };
        let streaming = app.services.find::<PromptService>().is_some_and(|p| p.streams().is_streaming(session_key).is_some());
        streaming || app.services.find::<Mutex<TurnLedger>>().is_some_and(|l| lock(&l).sources_of(session_key).contains(&TurnSource::Boot))
    }

    fn post_chat(&self, body: Value) -> PortFuture<'_, Result<Option<RouteReply>, String>> {
        Box::pin(post(self.app.clone(), body))
    }

    /// The mark and the index move together: `owed_answers` is what the boot loads.
    fn settle(&self, owed: &OwedAnswer) {
        let Some(app) = self.app.upgrade() else { return };
        let Some(prompt) = app.services.find::<PromptService>() else { return eprintln!("[answer-relay] not wired: server-prompt::PromptService") };
        let owed = owed.clone();
        self.runtime.spawn(async move {
            let (session, tool, row) = (owed.session_key.clone(), owed.tool_call_id.clone(), owed.row_id.clone());
            let done = app.ctx.db.write(move |db| {
                // The lock first: the row is read, changed and written back, and its turn may end meanwhile.
                let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
                if let Some(row) = row.filter(|r| !r.is_empty()) {
                    let patch = serde_json::Map::from_iter([("answerRelay".to_string(), Value::from("sent"))]);
                    if let Err(error) = prompt.thread(&tx).update_tool_call_fields(&session, &tool, &patch, Some(&row)) {
                        return Ok(Err(error.to_string()));
                    }
                }
                owed_answers::mark_answer_not_owed(&tx, &session, &tool)?;
                let topic: Option<String> = tx.query_row("SELECT id FROM topics WHERE session_key = ?", [&session], |r| r.get(0)).optional()?;
                tx.commit()?;
                Ok(Ok(topic))
            });
            match done.await {
                Ok(Ok(topic)) => {
                    let mut frame = json!({ "type": "stream:tool_update", "sessionKey": owed.session_key, "toolCallId": owed.tool_call_id, "answerRelay": "sent" });
                    if let Some(topic) = topic {
                        frame["topicId"] = topic.into();
                    }
                    app.ctx.events.publish(frame);
                }
                Ok(Err(error)) => eprintln!("[answer-relay] {} not settled: {error}", owed.session_key),
                Err(error) => eprintln!("[answer-relay] {} not settled: {error}", owed.session_key),
            }
        });
    }

    fn now_ms(&self) -> i64 {
        now_ms()
    }

    fn set_timer(&self, session_key: &str, ms: i64) -> u64 {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let (app, timers, session) = (self.app.clone(), self.timers.clone(), session_key.to_string());
        let mut held = lock(&self.timers);
        let task = self.runtime.spawn(async move {
            tokio::time::sleep(Duration::from_millis(ms.max(0) as u64)).await;
            // Out of the map first: clearing a fired timer must not stop its post.
            lock(&timers).remove(&id);
            if let Some(relay) = app.upgrade().and_then(|app| app.services.find::<AnswerRelay>()) {
                relay.on_timer(&session).await;
            }
        });
        held.insert(id, task);
        id
    }

    fn clear_timer(&self, timer: u64) {
        if let Some(task) = lock(&self.timers).remove(&timer) {
            task.abort();
        }
    }

    fn log(&self, line: &str) {
        eprintln!("[answer-relay] {line}");
    }
}

struct Rows;

impl QuestionText for Rows {
    fn answer_message(&self, call: &Value) -> Option<String> {
        let answers = outlives::answers_of(&call["userResponse"])?;
        Some(outlives::answer_as_next_message(&outlives::question_texts(Some(call)), answers))
    }
}

impl AnswerRows for Rows {
    fn owed_from_row(&self, tool_call_id: &str, session_key: &str, row_id: &str, tool_calls: &Sql, blocks: &Sql) -> Result<Option<Value>, String> {
        let decode = |value: &Sql| topics_server_db::decode_col(value).map_err(|e| e.to_string());
        let row = AskRow { id: row_id.to_string(), tool_calls: decode(tool_calls)?, blocks: decode(blocks)? };
        let call = outlives::stored_tool_call(std::slice::from_ref(&row), tool_call_id);
        let owed = call.and_then(|call| owed_answer_of(&call, Some(session_key), row_id, self));
        Ok(owed.map(|o| json!({ "sessionKey": o.session_key, "toolCallId": o.tool_call_id, "rowId": o.row_id, "content": o.content })))
    }
}

/// The answer a stored call still owes the model, for the cleanup at boot.
pub(in crate::wire) fn owed_by_call(call: &Value, session_key: Option<&str>, row_id: &str) -> Option<OwedAnswer> {
    owed_answer_of(call, session_key, row_id, &Rows)
}

/// `{sessionKey, toolCallId, rowId, content}` as the routes hand it over.
pub(super) fn owed_of(value: &Value) -> Option<OwedAnswer> {
    let text = |name: &str| value[name].as_str().map(str::to_string);
    Some(OwedAnswer { session_key: text("sessionKey")?, tool_call_id: text("toolCallId")?, row_id: text("rowId"), content: text("content")? })
}

/// A carry as the turn engine holds it (`Carry` of `lib/answer-relay.ts`).
pub(in crate::wire::chat_api) fn carry_value(carry: &Carry) -> Value {
    let answers: Vec<Value> = carry
        .answers
        .iter()
        .map(|o| json!({ "sessionKey": o.session_key, "toolCallId": o.tool_call_id, "rowId": o.row_id, "content": o.content }))
        .collect();
    json!({ "id": carry.id, "sessionKey": carry.session_key, "answers": answers, "turnStarted": carry.turn_started })
}

pub(in crate::wire::chat_api) fn carry_of(value: &Value) -> Option<Carry> {
    Some(Carry {
        id: value["id"].as_u64()?,
        session_key: value["sessionKey"].as_str()?.to_string(),
        answers: value["answers"].as_array()?.iter().filter_map(owed_of).collect(),
        turn_started: value["turnStarted"] == true,
    })
}

pub(super) fn install(app: &Arc<App>) {
    let host = Relay { app: Arc::downgrade(app), runtime: Handle::current(), timers: Arc::default(), next: AtomicU64::new(0) };
    app.services.put(Arc::new(AnswerRelay::new(Arc::new(host))));
}

pub(super) fn start(app: &Arc<App>) {
    let Some(relay) = app.services.find::<AnswerRelay>() else { return };
    let runtime = Handle::current();
    match app.services.find::<TurnEnded>() {
        Some(ended) => {
            let (relay, runtime) = (relay.clone(), runtime.clone());
            ended.on_turn_ended(move |session| {
                let (relay, session) = (relay.clone(), session.to_string());
                runtime.spawn(async move { relay.on_turn_ended(&session).await });
            });
        }
        None => eprintln!("[solo] not wired: server-chat::TurnEnded, an owed answer waits for the next request"),
    }
    // Nothing is posted until the owed answers are loaded and the turns that
    // survived the restart are decided.
    relay.hold();
    let app = app.clone();
    runtime.spawn(async move {
        let loaded = app.ctx.db.write(|db| owed_answers::load_owed_answers(db, &Rows)).await;
        let owed: Vec<OwedAnswer> = match loaded {
            Ok(found) => found.iter().filter_map(owed_of).collect(),
            Err(error) => {
                eprintln!("[answer-relay] owed answers not loaded: {error}");
                Vec::new()
            }
        };
        let sessions: Vec<String> = owed.iter().map(|o| o.session_key.clone()).collect();
        for answer in owed {
            relay.enqueue(answer).await;
        }
        if let Some(ledger) = app.services.find::<Mutex<TurnLedger>>() {
            while sessions.iter().any(|s| lock(&ledger).sources_of(s).contains(&TurnSource::Boot)) {
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        }
        relay.release_hold().await;
    });
}

/// Queues an answer from a synchronous port: queued when this returns, so a
/// message written next already finds it, and posted in the background.
pub(super) fn enqueue(relay: Arc<AnswerRelay>, runtime: &Handle, owed: OwedAnswer) {
    // Under a hold the push has nothing to wait for: one poll completes it.
    relay.hold();
    let done = pin!(relay.enqueue(owed)).poll(&mut Context::from_waker(Waker::noop()));
    debug_assert!(done.is_ready());
    runtime.spawn(async move { relay.release_hold().await });
}
