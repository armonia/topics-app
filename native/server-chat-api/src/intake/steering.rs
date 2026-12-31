//! `chat-steer.ts`: messages that do not get a turn of their own right away.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, LazyLock, Mutex, PoisonError, Weak};
use std::time::Duration;

use serde_json::{json, Map, Value};

use super::{bump_topic_activity, js, obj, Answer, ChatRequest, IntakeState, Waiting};
use crate::ports::IntakePort;

/// A held turn sent again meets a chat still answering: when it asks again.
pub const HELD_CHAT_RETRY: Duration = Duration::from_millis(5_000);

#[derive(Debug, Clone, Default)]
pub struct SteerMeta {
    pub key: Option<String>,
    pub dispatched: bool,
    pub dispatched_for: Vec<String>,
    pub author: Option<Value>,
    pub into: Option<Value>,
    /// What the message's own turn needs, if the running turn never reads it.
    pub replay: Value,
    /// Who wrote it and to whom, worked out when it arrived; kept off `replay`,
    /// which travels as a request body.
    pub route: Option<Value>,
    /// Read back from the store: `replay` is the server's own copy of the request.
    pub restored: bool,
}

impl SteerMeta {
    pub fn json(&self) -> Value {
        let mut meta = json!({ "key": self.key, "dispatched": self.dispatched, "dispatchedFor": self.dispatched_for, "author": self.author, "into": self.into, "replay": self.replay });
        if let Some(route) = &self.route {
            meta["route"] = route.clone();
        }
        meta
    }

    /// The meta an item of the steer queue carries, as [`SteerMeta::json`] wrote it.
    pub fn from_json(meta: &Value) -> Self {
        let some = |name: &str| meta.get(name).filter(|v| !v.is_null()).cloned();
        SteerMeta {
            key: meta["key"].as_str().map(str::to_string),
            dispatched: meta["dispatched"] == true,
            dispatched_for: meta["dispatchedFor"].as_array().into_iter().flatten().filter_map(|v| v.as_str().map(str::to_string)).collect(),
            author: some("author"),
            into: some("into"),
            replay: meta["replay"].clone(),
            route: some("route"),
            restored: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct SteerItem {
    pub id: String,
    pub text: String,
    pub meta: SteerMeta,
}

impl SteerItem {
    /// Every steered row carries a key, so writing it twice stores it once.
    pub fn key(&self) -> &str {
        self.meta.key.as_deref().unwrap_or(&self.id)
    }
}

/// What the replayed turn of a steered message declares of its sender.
fn declared_again(meta: &SteerMeta) -> Option<Value> {
    let mut sender = Map::new();
    if let Some(route) = &meta.route {
        sender.insert("route".into(), route.clone());
    }
    if meta.replay["byPerson"] == true {
        sender.insert("byPerson".into(), true.into());
    }
    (!sender.is_empty()).then_some(Value::Object(sender))
}

pub(crate) fn replay_fields(body: &Value, sent_by_agent: bool, recall_trusted: bool, by_person: bool) -> Value {
    let mut out = Map::new();
    if by_person {
        out.insert("byPerson".into(), true.into());
    }
    if recall_trusted && (body["recall"].is_object() || body["recall"].is_array()) {
        out.insert("recall".into(), body["recall"].clone());
        out.insert("recallTrusted".into(), true.into());
    }
    if sent_by_agent {
        out.insert("fromAgent".into(), true.into());
    }
    for name in ["model", "provider"] {
        if js::trimmed(&body[name]).is_some() {
            out.insert(name.into(), body[name].clone());
        }
    }
    if body["fastMode"] == Value::Bool(true) {
        out.insert("fastMode".into(), true.into());
    }
    if body["handedOver"] == Value::Bool(true) {
        out.insert("handedOver".into(), true.into());
    }
    Value::Object(out)
}

pub(crate) struct SteerRequest<'a> {
    pub key: Option<String>,
    pub slot: Option<String>,
    pub dispatched: bool,
    pub dispatched_for: Vec<String>,
    pub live_message_id: Option<Value>,
    pub sent_by_agent: bool,
    pub route: Option<Value>,
    pub by_person: bool,
    /// The text with what its mentions refer to, for this writer.
    pub told: &'a dyn Fn(&str) -> String,
}

/// `None` when the turn takes no messages: the caller answers the usual 409.
/// The row is written when the loop takes the message, not now.
pub(crate) fn steer_into_running_turn(port: &impl IntakePort, state: &IntakeState, req: &ChatRequest, body: &Value, session_key: &str, m: SteerRequest<'_>) -> Option<Answer> {
    let last = body["messages"].as_array().and_then(|a| a.last())?;
    let text = if last["role"] == "user" { last["content"].as_str().unwrap_or("") } else { "" };
    // A slash command is a command to the route, not words for the model.
    if js::trim(text).is_empty() || js::trim(text).starts_with('/') {
        return None;
    }
    let meta = SteerMeta {
        key: m.key, dispatched: m.dispatched, dispatched_for: m.dispatched_for, author: req.author(port),
        into: m.live_message_id.clone(), replay: replay_fields(body, m.sent_by_agent, false, m.by_person), route: m.route, restored: false,
    };
    let mut queued = meta.json();
    // What the model reads, worked out now that the writer is known.
    queued["prompt"] = (m.told)(text).into();
    let id = port.offer_steer(session_key, text, queued)?;
    if let Some(slot) = m.slot {
        state.pending().insert(slot, id.clone());
    }
    Some(Answer::json(202, json!({ "steered": true, "steerId": id, "messageId": m.live_message_id })))
}

/// The running turn read the message: its row is written now.
pub fn steered_taken(port: &impl IntakePort, state: &IntakeState, session_key: &str, item: &SteerItem) {
    let key = item.key();
    let slot = format!("{session_key} {key}");
    state.pending().remove(&slot);
    let content = Value::from(item.text.as_str());
    let mut marks: Vec<Value> = port
        // Never the marks of an equal row before it: words steered in are new.
        .user_row_marks(json!({ "dispatched": item.meta.dispatched, "commentIds": item.meta.dispatched_for, "byPerson": item.meta.replay["byPerson"] == true }))
        .and_then(|m| m.as_array().cloned())
        .unwrap_or_default();
    // Read by the turn of `into`, though written after its row.
    marks.push(port.steered_mark(&item.meta.json()));
    let marks = Value::Array(marks);
    let stored = match port.append_local_message(session_key, "user", &content, item.meta.author.as_ref(), Some(&marks), Some(key)) {
        Ok(stored) => stored,
        Err(error) => {
            match port.key_taken_by(&error, session_key, Some(key)) {
                Some(taken) => {
                    state.room.leave(session_key, key);
                    port.note_steer_message(session_key, &item.id, &taken)
                }
                None => eprintln!("[steer] {session_key} {}: taken by the turn, row not written: {error}", item.id),
            }
            return;
        }
    };
    // The row is its copy now.
    state.room.leave(session_key, key);
    let row = js::display_opt(stored.get("id"));
    port.idempotency_remember(&slot, &row);
    port.note_steer_message(session_key, &item.id, &row);
    port.attended_by_steer(session_key, &item.meta.json());
    if let Some(topic) = port.topic_by_session_key(session_key) {
        port.broadcast_all(obj(vec![
            ("type", Some("message:new".into())), ("topicId", topic.get("id").cloned()), ("sessionKey", Some(session_key.into())), ("role", Some("user".into())),
            ("messageId", stored.get("id").cloned()), ("content", Some(content.clone())), ("preview", Some(js::slice(&item.text, 100).into())),
            ("blocks", stored.get("blocks").filter(|b| b.as_array().is_some_and(|a| !a.is_empty())).cloned()),
            ("clientMessageId", item.meta.key.as_ref().filter(|k| !k.is_empty()).map(|k| k.as_str().into())),
        ]));
        bump_topic_activity(port, &topic);
    }
}

/// The chat route, as a message sent on someone's behalf goes through it again.
#[allow(async_fn_in_trait)]
pub trait Route {
    /// `Err`: the route threw. A successful stream is drained by the route.
    async fn post(&self, request: ChatRequest) -> Result<Answer, String>;

    /// Is a turn open on the chat (a stream, or the ledger)? Asked before a
    /// held message is posted: a busy chat is not asked again and again.
    fn busy(&self, _session_key: &str) -> bool {
        false
    }

    /// Resolves at the next end of a turn of the chat; never, for a route that
    /// hears none.
    fn turn_ended(&self, _session_key: &str) -> impl Future<Output = ()> + Send {
        std::future::pending()
    }

    /// Lists a held message in the chat's line, so whichever turn opens first
    /// carries it with the others.
    fn wait_in_line(&self, _session_key: &str, _payload: &str, _sender: Option<&Value>) {}

    /// The listed message is not going to ride: the pause took it back, or the
    /// route answered it for good.
    fn leave_line(&self, _session_key: &str, _payload: &str) {}
}

/// One send of held messages at a time for a chat: the others wait here, and
/// ask whether it is busy only when the one before them is done.
pub fn chat_lane(session_key: &str) -> Arc<tokio::sync::Mutex<()>> {
    static LANES: LazyLock<Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>> = LazyLock::new(Mutex::default);
    let mut lanes = LANES.lock().unwrap_or_else(PoisonError::into_inner);
    lanes.retain(|_, lane| lane.strong_count() > 0);
    if let Some(lane) = lanes.get(session_key).and_then(Weak::upgrade) {
        return lane;
    }
    let lane = Arc::default();
    lanes.insert(session_key.to_string(), Arc::downgrade(&lane));
    lane
}

/// The end of a replay.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplayOutcome {
    Sent,
    ChatGone,
    AlreadyStored,
    GaveUp,
    /// The machine ceiling holds it, and it stays in the chat's line.
    Parked,
    /// The turn that survived with the CLI that was given it decides.
    Adopted,
    /// A person's Stop holds it: the chat's next turn carries it.
    Held,
}

/// Why a try did not get the message a turn.
enum Refused {
    Busy,
    Unreachable,
    Refusal,
}

/// The ordinary turn of a steered message the running turn did not take: sent
/// when the session is free, a turn end being the signal and a timer the
/// backup. Somebody else's turn waits, as does a route nobody can serve; five
/// refusals stop the tries and say so.
pub async fn replay_returned_steer(port: &impl IntakePort, state: &IntakeState, route: &impl Route, session_key: &str, item: &SteerItem) -> ReplayOutcome {
    let key = item.key().to_string();
    state.pending().remove(&format!("{session_key} {key}"));
    let mut payload = if item.meta.replay.is_object() { item.meta.replay.clone() } else { json!({}) };
    payload["sessionKey"] = session_key.into();
    payload["messages"] = json!([{ "role": "user", "content": item.text }]);
    payload["clientMessageId"] = key.as_str().into();
    if item.meta.dispatched {
        payload["dispatched"] = true.into();
    }
    if !item.meta.dispatched_for.is_empty() {
        payload["dispatchedFor"] = json!(item.meta.dispatched_for);
    }
    // In line until a turn has it: whoever opens one first takes it along.
    let mut kept = payload.clone();
    if let Some(kept) = kept.as_object_mut() {
        kept.remove("messages");
    }
    let joined = state.room.join(session_key, Waiting {
        id: item.id.clone(), key: key.clone(), text: item.text.clone(), author: item.meta.author.clone(),
        sender: item.meta.route.as_ref().map_or_else(|| json!({}), |route| json!({ "route": route })), body: kept,
        ..Waiting::default()
    });
    // Whoever said 202 for it wrote it already; this try still sends it.
    if let Err(error) = joined {
        eprintln!("[steer] {session_key} {}: not written while it waits: {error}", item.id);
    }
    // What the line keeps is the request as it arrived, with the marks of its row
    // and its sender: sent by itself it is the same message.
    let listed = state.room.get(session_key, &key);
    if let Some(mut whole) = listed.as_ref().map(|w| w.body.clone()).filter(Value::is_object) {
        if let Some(fields) = whole.as_object_mut() {
            fields.remove("recall");
            for (name, value) in payload.as_object().into_iter().flatten() {
                fields.insert(name.clone(), value.clone());
            }
        }
        payload = whole;
    }
    let sender = listed.map(|w| w.sender).filter(|s| s.as_object().is_some_and(|s| !s.is_empty()));
    // Read back from the store, and written to the CLI by the last server: the
    // adoption of its turn gets a moment to claim it.
    let mut wired = state.room.get(session_key, &key).is_some_and(|w| w.restored);
    if wired {
        tokio::time::sleep(HELD_CHAT_RETRY).await;
    }
    let mut failures = 0u32;
    let mut unreachable = 0u32;
    loop {
        if state.room.get(session_key, &key).is_some_and(|w| w.stopped) {
            return ReplayOutcome::Held;
        }
        // Handed over by a phone and out of the line, or listed again under
        // another id: a Stop gave it back (CHAT-QUEUE-12), a turn had it, or
        // «send now» gave it to the running turn.
        let gone = || item.meta.replay["handedOver"] == Value::Bool(true) && state.room.get(session_key, &key).is_none_or(|w| w.id != item.id);
        if gone() {
            return ReplayOutcome::Held;
        }
        // Claimed by that turn, or already decided by it (read, stopped): not this try's.
        if wired && !state.room.get(session_key, &key).is_some_and(|w| w.restored) {
            return ReplayOutcome::Adopted;
        }
        let open = || port.is_streaming(session_key).is_some() || port.turn_ledger(session_key, false).is_some_and(|l| l.open);
        let lane = chat_lane(session_key);
        let (mine, busy) = match open() {
            true => (None, true),
            // One send at a time for the chat: looked at again once it is ours.
            false => {
                let turn = lane.lock().await;
                (Some(turn), open())
            }
        };
        if wired && !state.room.get(session_key, &key).is_some_and(|w| w.restored) {
            return ReplayOutcome::Adopted;
        }
        if gone() {
            return ReplayOutcome::Held;
        }
        let wait = if busy {
            5_000
        } else {
            // A chat archived or deleted meanwhile gets no turn from the machine.
            match port.topic_by_session_key(session_key) {
                Some(topic) if port.chat_takes_turns(&topic, session_key) => {}
                _ => {
                    state.room.leave(session_key, &key);
                    port.note_steer_failed(session_key, &item.id);
                    return ReplayOutcome::ChatGone;
                }
            }
            // Nobody adopted a turn for it: the CLI that had it is gone.
            if wired {
                wired = false;
                state.room.release(session_key, std::slice::from_ref(&key));
            }
            let request = ChatRequest {
                body: Some(payload.clone()),
                replay_author: Some(item.meta.author.clone()),
                declared_sender: sender.clone().or_else(|| declared_again(&item.meta)),
                trusted_recall_replay: item.meta.replay["recallTrusted"] == Value::Bool(true),
                from_waiting: true,
                server_built: item.meta.restored,
                ..ChatRequest::default()
            };
            let refused = match route.post(request).await {
                // Held by the machine ceiling, which sends it from now on. It stays
                // in line: the turn that opens first still carries it with the others.
                Ok(Answer::Json { status: 202, body }) if body["code"] == "machine_busy" => return ReplayOutcome::Parked,
                // Restored into a project still paused: the pause holds it again, listed as before.
                Ok(Answer::Json { status: 202, body }) if body["code"] == "project_paused" => return ReplayOutcome::Parked,
                Ok(Answer::Sse { .. }) => None,
                Ok(Answer::Json { status, .. }) if (200..300).contains(&status) => None,
                Ok(Answer::Json { status: 409, body }) if body["code"] == "duplicate_message" => {
                    state.room.settle(session_key, &key);
                    if let Some(row) = body["messageId"].as_str() {
                        port.waiting_taken(session_key, &item.id, row);
                    }
                    return ReplayOutcome::AlreadyStored;
                }
                Ok(Answer::Json { status: 409, body }) if body["code"] == "stream_in_flight" => Some(Refused::Busy),
                // Nobody could take it (a 5xx, no engine for its model, a throw): not a verdict on the message.
                Ok(Answer::Json { status, body }) if status >= 500 || body["code"] == "topics_routing_incompatible" => Some(Refused::Unreachable),
                Ok(Answer::Thrown(_)) | Err(_) => Some(Refused::Unreachable),
                Ok(Answer::Json { .. }) => Some(Refused::Refusal),
            };
            match refused {
                None => {
                    let slot = format!("{session_key} {key}");
                    if let Some(row) = port.idempotency_lookup(&slot).or_else(|| port.row_stored_under_key(session_key, &key)) {
                        port.waiting_taken(session_key, &item.id, &row);
                    }
                    state.room.settle(session_key, &key);
                    return ReplayOutcome::Sent;
                }
                Some(Refused::Busy) => 5_000,
                Some(Refused::Unreachable) => {
                    unreachable = 5.min(unreachable + 1);
                    60_000.min(2_000 * 2u64.pow(unreachable))
                }
                Some(Refused::Refusal) => {
                    failures += 1;
                    // Said on its status, and the copy stays: the chat's next turn or the next start carries it.
                    if failures >= 5 {
                        port.note_steer_failed(session_key, &item.id);
                        return ReplayOutcome::GaveUp;
                    }
                    60_000.min(2_000 * 2u64.pow(failures))
                }
            }
        };
        drop(mine);
        tokio::select! {
            () = port.turn_ended(session_key) => {}
            () = tokio::time::sleep(Duration::from_millis(wait)) => {}
        }
    }
}

/// The end of one try at a held message: what its keeper does with its copy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HeldSend {
    /// It has a turn, a place in the chat's line on disk, or an answer that
    /// makes it moot: the copy goes.
    Done,
    /// The project is paused again: the pause keeps its own copy.
    Paused,
    /// The chat answers something this message cannot ride in: ask again.
    Busy,
    /// Nobody took it, because the route failed or the chat's engine is not
    /// there: the copy stays.
    Failed(String),
}

/// One try at a turn the project pause or the machine ceiling held. A busy chat
/// takes its words into its line, which is on disk. What cannot ride in another
/// turn (a command, a goal nudge) is `Busy`: whoever holds it asks again after
/// [`HELD_CHAT_RETRY`], however long that lasts. Its body lost the marks of the
/// server's wakes when it came from outside, so the ones it still has are the
/// server's; the credential that named its sender is not in it.
pub async fn resend_held_chat(route: &impl Route, session_key: &str, payload: &str, sender: Option<&Value>) -> HeldSend {
    if route.busy(session_key) {
        return HeldSend::Busy;
    }
    let body = serde_json::from_str::<Value>(payload).ok().map(queued_if_busy);
    match route.post(ChatRequest { body, server_built: true, declared_sender: sender.cloned(), from_waiting: true, ..ChatRequest::default() }).await {
        Ok(Answer::Json { status: 409, body }) if body["code"] == "stream_in_flight" => HeldSend::Busy,
        Ok(Answer::Json { status: 202, body }) if body["code"] == "project_paused" => HeldSend::Paused,
        // An earlier try was taken.
        Ok(Answer::Json { status: 409, body }) if body["code"] == "duplicate_message" => HeldSend::Done,
        Ok(Answer::Json { status, body }) if status >= 500 || body["code"] == "topics_routing_incompatible" => {
            HeldSend::Failed(format!("HTTP {status} {}", body["error"].as_str().unwrap_or_default()))
        }
        Ok(Answer::Json { status, body }) => {
            if !(200..300).contains(&status) {
                eprintln!("[chat] held turn of {session_key} refused on resume: HTTP {status} {}", body["code"]);
                route.leave_line(session_key, payload);
            }
            HeldSend::Done
        }
        Ok(Answer::Sse { .. }) => HeldSend::Done,
        Ok(Answer::Thrown(error)) | Err(error) => HeldSend::Failed(error),
    }
}

/// A held message never steers (a steered one is kept in memory until the turn
/// reads it) and asks for the line instead of a refusal. A goal nudge does not:
/// whether it still holds is asked again before each try.
fn queued_if_busy(mut body: Value) -> Value {
    if let Some(fields) = body.as_object_mut() {
        fields.remove("steer");
        if fields.get("goalNudge").is_none_or(Value::is_null) {
            fields.insert("deliverWhenIdle".into(), true.into());
        }
    }
    body
}

/// The line as the store held it when the process started: every message back in
/// line, and the item that sends each. The first turn takes them all; the others
/// find theirs gone.
pub fn restore_line(state: &IntakeState, stored: Vec<(String, Waiting)>) -> Vec<(String, SteerItem)> {
    stored
        .into_iter()
        .map(|(session_key, waiting)| {
            let mut replay = if waiting.body.is_object() { waiting.body.clone() } else { json!({}) };
            if waiting.sender["byPerson"] == true {
                replay["byPerson"] = true.into();
            }
            let meta = SteerMeta {
                key: Some(waiting.key.clone()),
                dispatched: replay["dispatched"] == true,
                dispatched_for: replay["dispatchedFor"].as_array().into_iter().flatten().filter_map(|v| v.as_str().map(str::to_string)).collect(),
                author: waiting.author.clone(),
                into: None,
                replay,
                route: waiting.sender.get("route").cloned(),
                restored: true,
            };
            let item = SteerItem { id: waiting.id.clone(), text: waiting.text.clone(), meta };
            // One a Stop held is back in line and sends nothing by itself.
            let sends = !waiting.stopped;
            state.room.restore(&session_key, waiting);
            sends.then_some((session_key, item))
        })
        .flatten()
        .collect()
}
