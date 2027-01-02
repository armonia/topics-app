//! `POST /api/chat`, `POST /api/chat/abort` and `GET /api/chat/steer`: the turn
//! engine of `server-chat-api`, driven with the server's services.
//!
//! Each turn runs on a blocking thread of its own, with its own database
//! connection: the port methods are synchronous. The SSE answer is only a
//! reader of the turn. When the server stops, every live turn's row is written.

mod abort;
mod around;
mod background;
#[cfg(test)]
mod context_tests;
pub(in crate::wire::chat_api) mod gateway;
mod intake;
mod line;
#[cfg(test)]
mod own_key_tests;
mod ports;
#[cfg(test)]
mod sender_tests;
#[cfg(test)]
mod sse_tests;
mod stream;

pub(crate) use intake::proven_session;
pub(crate) use stream::Columns;

use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, PoisonError, Weak};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::{RawQuery, Request};
use axum::http::{header, HeaderMap, HeaderValue};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
use tokio::sync::oneshot;
use topics_server_agents_around::terminals::sse_ping::SseNudge;
use topics_server_chat::api::{SteerItem as QueuedSteer, SteerSink, TurnEnded, TurnLedger, TurnSteer};
use topics_server_chat_api::api::{
    self, drive_turn, ChatRequest, ChatStream, DriveEnd, IntakeState, Outcome, ProviderEvent, Route, SendMode, SendPlan, TurnMessage, TurnScope, Windows,
};
use topics_server_chat_api::intake::{finish_scope, restore_line, SteerMeta, Waiting, WaitingRoom};
use topics_server_chat_api::ports::{IntakePort, StreamPorts};
use topics_server_core::{Caller, Ctx, Reply, Role};
use topics_server_prompt::service::PromptService;
use topics_server_prompt::{assemble_turn_context, ProviderChatMessage, TurnInput as ContextInput};
use topics_server_providers::{Handler, Provider, SendOptions, StreamEvent};

use super::topics::url_pairs;
pub(in crate::wire::chat_api) use super::topics::host::Codec;
use crate::wire::chat::Stopping;
use crate::App;
use ports::{lock, Ports};

/// Marks a request this process built (`internalRequest` of Bun). It is an
/// extension of the request, which only code of the server can add: nothing a
/// client sends turns into one.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ServerBuilt;

/// A request server code sends to the chat route: the marks of its own wakes are
/// true, and it says who is writing (`declareSender` of Bun, the JSON of
/// `server-shared`'s `message_route`). An extension too: no client can set it.
#[derive(Debug, Clone, Default)]
pub(crate) struct OwnWords(pub(crate) Option<Value>);

/// The routes for code of the server that wakes a chat by itself (a mail, a pull
/// request, the checks of a card): whatever goes through them carries the
/// server's words, so its row is never signed by the person.
pub(crate) fn own_routes(app: &Arc<App>) -> Router<Ctx> {
    app.router().layer(axum::Extension(OwnWords::default()))
}

/// What the routes keep between requests.
#[derive(Default)]
struct RouterState {
    intake: IntakeState,
    idempotency: Mutex<HashMap<String, String>>,
    /// The chats whose browser pane already followed a localhost address.
    navigated: Mutex<HashSet<String>>,
    /// The turns in flight, to tell them the server is stopping.
    turns: Mutex<Vec<(String, UnboundedSender<TurnMessage>)>>,
    /// What was in line when the process stopped, and is still to send.
    to_send: Mutex<Vec<(String, api::SteerItem)>>,
}

fn router_state(app: &App) -> Arc<RouterState> {
    app.services.get::<RouterState>()
}

/// The chat is taken by a turn nobody else can see yet: neither its stream nor the ledger has it.
pub(crate) fn is_opening(app: &App, session_key: &str) -> bool {
    router_state(app).intake.room.is_opening(session_key)
}

/// Holds a chat as an opening turn does, until the answer is dropped.
#[cfg(test)]
pub(crate) fn hold_opening(app: &App, session_key: &str) -> impl Drop {
    router_state(app).intake.room.open(session_key).expect("nobody else is opening a turn")
}

/// The chat's pane went somewhere: a localhost address in the answer moves it no more.
pub(crate) fn mark_navigated(app: &App, topic_id: &str) {
    lock(&router_state(app).navigated).insert(topic_id.to_string());
}

/// Stops the live turns of a session and waits until they have written their
/// last: the abort route writes the row after them, never under them. Off the
/// runtime's workers only.
fn stop_live(app: &App, session_key: &str) {
    let turns: Vec<_> = lock(&router_state(app).turns).iter().filter(|t| t.0 == session_key).map(|t| t.1.clone()).collect();
    for turn in turns {
        let (done, applied) = oneshot::channel();
        if turn.send(TurnMessage::ExternalAbort).is_ok() && turn.send(TurnMessage::Barrier(done)).is_ok() {
            // An actor that ended meanwhile drops the sender: nothing left to wait for.
            let _ = applied.blocking_recv();
        }
    }
}

pub(super) fn install(app: &Arc<App>) {
    let mut state = RouterState::default();
    state.intake.room = WaitingRoom::stored(Arc::new(line::DbLine(Arc::downgrade(app))));
    app.services.put(Arc::new(state));
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let (chat, abort, steer) = (app.clone(), app.clone(), app.clone());
    Router::new()
        .route("/api/chat", post(move |ctx: Ctx, req: Request| chat_route(chat.clone(), ctx, req)))
        .route("/api/chat/abort", post(move |ctx: Ctx, req: Request| abort_route(abort.clone(), ctx, req)))
        .route("/api/chat/steer", get(move |RawQuery(query): RawQuery| steer_route(steer.clone(), query)))
}

/// What a live turn has not written is a writer in `TurnBodyFlushers`, which
/// `wire/chat.rs` flushes while the runtime stops: only the steered messages need
/// a hand of their own.
pub(super) fn start(app: &Arc<App>) {
    if let Some(steer) = app.services.find::<TurnSteer>() {
        steer.set_sink(Some(Arc::new(SteeredRows(Arc::downgrade(app)))));
    }
    restore_stored_line(app);
}

/// What was in line when the process stopped goes back in line, before any request.
fn restore_stored_line(app: &Arc<App>) {
    let state = router_state(app);
    let restored = restore_line(&state.intake, line::stored(app));
    if let Some(steer) = app.services.find::<TurnSteer>() {
        for (session_key, item) in &restored {
            steer.in_line(session_key, &item.id);
        }
    }
    state.to_send.lock().unwrap_or_else(PoisonError::into_inner).extend(restored);
}

/// And is sent, once the server knows which turns survived the restart.
pub(crate) fn send_stored_line(app: &Arc<App>) {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
    let restored = std::mem::take(&mut *router_state(app).to_send.lock().unwrap_or_else(PoisonError::into_inner));
    if restored.is_empty() {
        return;
    }
    eprintln!("[chat] {} message(s) were waiting for a turn, sending them", restored.len());
    for (session_key, item) in restored {
        match Ports::new(app.clone(), HeaderMap::new(), None, false, false) {
            Ok(ports) => {
                let _inside = runtime.enter();
                replay(app.clone(), ports, session_key, item);
            }
            Err(error) => eprintln!("[chat] {session_key}: the waiting message is not sent: {error}"),
        }
    }
}

/// `setSteerSink`: the row of a message the running turn read, and the turn of
/// its own of one it did not.
struct SteeredRows(Weak<App>);

impl SteeredRows {
    fn ports(&self) -> Result<Ports, String> {
        let app = self.0.upgrade().ok_or("the server is stopping")?;
        Ports::new(app, HeaderMap::new(), None, false, false)
    }
}

impl SteerSink for SteeredRows {
    fn taken(&self, session_key: &str, item: &QueuedSteer) -> Result<(), String> {
        let ports = self.ports()?;
        let state = router_state(&ports.app);
        api::steered_taken(&ports, &state.intake, session_key, &steer_item(item));
        Ok(())
    }

    fn held(&self, session_key: &str, item: &QueuedSteer) -> Result<(), String> {
        let app = self.0.upgrade().ok_or("the server is stopping")?;
        router_state(&app).intake.room.hold_for_stop(session_key, steer_item(item).key());
        Ok(())
    }

    fn returned(&self, session_key: &str, item: &QueuedSteer) -> Result<(), String> {
        let ports = self.ports()?;
        let runtime = tokio::runtime::Handle::try_current().map_err(|e| e.to_string())?;
        let _inside = runtime.enter();
        // The turn that held it is over: it waits again.
        router_state(&ports.app).intake.room.release(session_key, &[steer_item(item).key().to_string()]);
        replay(ports.app.clone(), ports, session_key.to_string(), steer_item(item));
        Ok(())
    }

    fn written(&self, session_key: &str, item: &QueuedSteer, uuid: &str) {
        let Some(app) = self.0.upgrade() else { return };
        router_state(&app).intake.room.bind_wire(session_key, steer_item(item).key(), json!({ "uuid": uuid, "meta": item.meta }));
    }

    fn claim(&self, session_key: &str) -> Vec<(String, QueuedSteer)> {
        let Some(app) = self.0.upgrade() else { return Vec::new() };
        let wired = router_state(&app).intake.room.claim_wired(session_key);
        wired
            .into_iter()
            .filter_map(|w| {
                let wire = w.wire?;
                Some((wire["uuid"].as_str()?.to_owned(), QueuedSteer { id: w.id, text: w.text, meta: wire["meta"].clone() }))
            })
            .collect()
    }
}

fn steer_item(item: &QueuedSteer) -> api::SteerItem {
    api::SteerItem { id: item.id.clone(), text: item.text.clone(), meta: SteerMeta::from_json(&item.meta) }
}

fn sse_response(body: Body) -> Response {
    let mut response = Response::new(body);
    for (name, value) in [("content-type", "text/event-stream"), ("cache-control", "no-cache, no-transform"), ("connection", "keep-alive"), ("x-accel-buffering", "no")] {
        response.headers_mut().insert(name, HeaderValue::from_static(value));
    }
    response
}

fn respond(answer: api::Answer) -> Response {
    match answer {
        api::Answer::Json { status, body } => Reply::json_status(status, body),
        api::Answer::Sse { body } => sse_response(Body::from(body)),
        api::Answer::Thrown(error) => {
            eprintln!("[chat] {error}");
            match error.starts_with("not wired:") {
                true => Reply::error(501, &error),
                false => Reply::error(500, "Internal Server Error"),
            }
        }
    }
}

struct Asked {
    headers: HeaderMap,
    device: Option<String>,
    guest: bool,
    internal: bool,
}

async fn chat_route(app: Arc<App>, ctx: Ctx, req: Request) -> Response {
    let (head, body) = req.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, 32 * 1024 * 1024).await else { return Reply::error(413, "body too large") };
    let caller: Option<&Caller> = head.extensions.get::<Caller>();
    let device = caller.unwrap_or(&ctx.caller).device.clone();
    let guest = caller.unwrap_or(&ctx.caller).role == Some(Role::Guest);
    let internal = head.extensions.get::<ServerBuilt>().is_some();
    let own = head.extensions.get::<OwnWords>().cloned();
    let idempotency_header = head.headers.get("x-idempotency-key").and_then(|v| v.to_str().ok()).map(str::to_string);
    let request = ChatRequest { body: serde_json::from_slice(&bytes).ok(), idempotency_header, server_built: internal || own.is_some(), declared_sender: own.and_then(|o| o.0), ..ChatRequest::default() };
    run_chat(app, request, Asked { headers: head.headers, device, guest, internal }).await
}

/// Starts the turn on its own thread and returns as soon as there is an answer.
async fn run_chat(app: Arc<App>, request: ChatRequest, asked: Asked) -> Response {
    let (answer, answered) = oneshot::channel();
    let handle = tokio::runtime::Handle::current();
    tokio::task::spawn_blocking(move || handle.block_on(turn(app, request, asked, answer)));
    answered.await.unwrap_or_else(|_| Reply::error(500, "Internal Server Error"))
}

/// A message the running turn did not take goes through the route again.
pub(crate) struct Again(pub(crate) Arc<App>);

impl Route for Again {
    fn busy(&self, session_key: &str) -> bool {
        let streaming = self.0.services.find::<PromptService>().is_some_and(|p| p.streams().is_streaming(session_key).is_some());
        streaming || self.0.services.find::<Mutex<TurnLedger>>().is_some_and(|ledger| lock(&ledger).is_open(session_key, &[]))
    }

    async fn turn_ended(&self, session_key: &str) {
        next_turn_end(&self.0, session_key).await
    }

    /// `Err` when nobody took the message. The HTTP answer of a failure is for a
    /// client; whoever sends a message again has to know that it still holds it.
    async fn post(&self, request: ChatRequest) -> Result<api::Answer, String> {
        // The stop closes the engines first: the route would answer that the
        // chat has none before it looks whether the chat is busy.
        if self.0.services.find::<Stopping>().is_some_and(|stopping| stopping.0.load(Ordering::SeqCst)) {
            return Err("the server is closing".into());
        }
        let asked = Asked { headers: HeaderMap::new(), device: None, guest: false, internal: false };
        let response = run_chat(self.0.clone(), request, asked).await;
        let status = response.status().as_u16();
        let sse = response.headers().get(header::CONTENT_TYPE).is_some_and(|v| v == "text/event-stream");
        if sse {
            crate::wire::chat::route::drain(response.into_body()).await?;
            return Ok(api::Answer::Sse { body: String::new() });
        }
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024).await.map_err(|e| e.to_string())?;
        let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        if status >= 500 {
            return Err(format!("HTTP {status} {}", body["error"].as_str().unwrap_or_default()));
        }
        Ok(api::Answer::Json { status, body })
    }
}

/// The port of the chat route, for a test of what waits on it.
#[cfg(test)]
pub(crate) fn test_ports(app: &Arc<App>) -> impl IntakePort {
    Ports::new(app.clone(), HeaderMap::new(), None, false, false).expect("ports")
}

/// Resolves at the next end of a turn of the chat. With none open it stays
/// waiting: whoever asks has its own timer.
pub(crate) async fn next_turn_end(app: &App, session_key: &str) {
    let Some(ended) = app.services.find::<TurnEnded>() else { return std::future::pending().await };
    let (heard, end) = oneshot::channel();
    let (heard, key) = (Mutex::new(Some(heard)), session_key.to_string());
    let listener = ended.on_turn_ended(move |session| {
        if session == key {
            if let Some(heard) = lock(&heard).take() {
                let _ = heard.send(());
            }
        }
    });
    let _listening = Listening(ended, listener);
    let _ = end.await;
}

/// Unsubscribed however the wait ends, a dropped one included.
struct Listening(Arc<TurnEnded>, u64);

impl Drop for Listening {
    fn drop(&mut self) {
        self.0.unsubscribe(self.1);
    }
}

fn replay(app: Arc<App>, ports: Ports, session_key: String, item: api::SteerItem) {
    // A task, not a thread of its own: its waits are dropped with the runtime.
    tokio::spawn(async move {
        let state = router_state(&app);
        api::replay_returned_steer(&ports, &state.intake, &Again(app.clone()), &session_key, &item).await;
    });
}

fn context_input(scope: &TurnScope, lean: bool) -> ContextInput {
    let messages = scope.messages.as_array().into_iter().flatten();
    ContextInput {
        session_key: scope.session_key.clone(),
        has_topic: scope.matched_topic.is_some(),
        topic_fast_mode: scope.matched_topic.as_ref().is_some_and(|t| t["fastMode"] == true),
        turn_user_content: scope.turn_user_content.as_str().unwrap_or_default().to_string(),
        last_user_message_id: None,
        // The turn's own row too: it is not the newest user row when others were
        // written after it, or when a resume sends a stored one again.
        carried_row_ids: scope.carried.iter().map(|c| c.0.clone()).chain(scope.lead_row.clone()).collect(),
        plan_mode: scope.plan_mode,
        body_fast_mode: scope.body["fastMode"] == true,
        body_lean: lean,
        messages: messages
            .filter_map(|m| Some(ProviderChatMessage { role: m["role"].as_str()?.to_string(), content: m["content"].as_str()?.to_string() }))
            .collect(),
    }
}

/// The envelope of the turn and the messages of the HTTP fallback.
fn assemble(ports: &Ports, scope: &TurnScope, lean: bool) -> Option<(Value, Vec<ProviderChatMessage>)> {
    let (envelope, messages) = ports.db("assemble the context", |db| assemble_turn_context(db, ports.prompt.context_ports(), &context_input(scope, lean)))?;
    Some((serde_json::to_value(&envelope).unwrap_or(Value::Null), messages))
}

async fn send(provider: Arc<dyn Provider>, handler: Option<Handler>, plan: SendPlan, session_key: String, row_id: String) -> DriveEnd {
    let Some(handler) = handler else { return DriveEnd::Failed("the turn has no handler".into()) };
    match plan.mode {
        SendMode::Reattach => match provider.reattach(&session_key, handler, Some(&row_id)).await {
            Ok(_) => DriveEnd::Done { run_id: None, not_sent: false },
            Err(error) => DriveEnd::Failed(error.to_string()),
        },
        // The engine already holds the events: they reach the handler before this returns.
        SendMode::Woken => match provider.adopt_woken_turn(&session_key, handler, Some(&row_id)) {
            true => DriveEnd::Done { run_id: Some("woken".into()), not_sent: false },
            false => DriveEnd::Failed("WOKEN_TURN_GONE".into()),
        },
        SendMode::Send => {
            let text = plan.user_content.as_str().unwrap_or_default().to_string();
            let options: SendOptions = serde_json::from_str(&plan.options.to_string()).unwrap_or_else(|error| {
                eprintln!("[chat] {session_key}: the options of the send do not read back, the message goes alone: {error}");
                SendOptions::default()
            });
            match provider.send_chat(&session_key, &text, handler, options).await {
                Ok(sent) => DriveEnd::Done { run_id: sent.run_id, not_sent: sent.not_sent == Some(true) },
                Err(error) => DriveEnd::Failed(error.to_string()),
            }
        }
    }
}

async fn turn(app: Arc<App>, request: ChatRequest, asked: Asked, answer: oneshot::Sender<Response>) {
    let ports = match Ports::new(app.clone(), asked.headers, asked.device, asked.guest, asked.internal) {
        Ok(ports) => ports,
        Err(error) => return drop(answer.send(respond(api::Answer::Thrown(error)))),
    };
    // Before anything is written: without providers no turn can run.
    if let Err(error) = ports.registry() {
        return drop(answer.send(respond(api::Answer::Thrown(error))));
    }
    // The probe of the resume sweep: an empty object names no chat and writes nothing.
    if request.body.as_ref().is_some_and(|b| b.as_object().is_some_and(|o| o.is_empty())) {
        return drop(answer.send(Reply::error(400, "sessionKey required")));
    }
    let state = router_state(&app);
    let session_key = request.body.as_ref().and_then(|b| b["sessionKey"].as_str()).unwrap_or_default().to_string();
    let mut request = request;
    let outcome = loop {
        match api::intake(&ports, &state.intake, request.clone()) {
            // Nobody holds a socket for it: it waits here, and its sender keeps its own copy.
            Outcome::WaitPlace { session_key: waiting, key } => {
                crate::wire::turn_ceiling::wait_place(&app, &waiting).await;
                // Another turn of the chat may have carried it meanwhile: it is
                // then found under its key.
                if let Some(key) = key {
                    request.idempotency_header = Some(key);
                    request.from_waiting = true;
                }
            }
            outcome => break outcome,
        }
    };
    let mut scope = match outcome {
        Outcome::Answer(reply) => return drop(answer.send(respond(reply))),
        Outcome::WaitPlace { .. } => unreachable!("the loop above waits it out"),
        Outcome::Queued { answer: reply, item } => {
            let session_key = ports.topic_by_session_key(&session_key).and_then(|t| t["sessionKey"].as_str().map(str::to_string)).unwrap_or(session_key);
            let _ = answer.send(respond(reply));
            return replay(app, ports, session_key, item);
        }
        Outcome::Proceed(scope) => *scope,
    };
    api::take_turn_checkpoint(&ports, &scope).await;
    let context = assemble(&ports, &scope, scope.body["contextMode"] == "lean");
    let Some((mut envelope, mut messages)) = context else { return drop(answer.send(Reply::error(500, "Internal Server Error"))) };
    if let Some(reply) = api::resolve_turn_provider(&ports, &mut scope) {
        return drop(answer.send(respond(reply)));
    }
    // A lean turn brings no rules, skills, memory or project files. An engine lives
    // without them only while its conversation still holds the copy it started with:
    // the native one knows what it holds, a CLI loses it with its session.
    let lost = |name: &str| match name {
        "topics" => !ports.holds_shared_context(name, &scope.session_key),
        name => ports.starts_cli_session(name, &scope.session_key),
    };
    if envelope["lean"] == true && lost(&scope.topic_provider.name) {
        if let Some(whole) = assemble(&ports, &scope, false) {
            (envelope, messages) = whole;
        }
    }
    finish_scope(&mut scope);
    ports.automatic_turn_model(&mut scope);
    let Some(provider) = ports.provider() else {
        api::end_request(&ports, &scope);
        return drop(answer.send(respond(api::Answer::Thrown("not wired: server-providers::Registry".into()))));
    };
    if !scope.use_ws {
        let messages: Value = messages.iter().map(|m| json!({ "role": m.role, "content": m.content })).collect();
        return drop(answer.send(http_fallback(ports, scope, messages).await));
    }

    let (inbox, received): (UnboundedSender<TurnMessage>, UnboundedReceiver<TurnMessage>) = unbounded_channel();
    let (chunks, body) = unbounded_channel::<Vec<u8>>();
    let ping = {
        let chunks = chunks.clone();
        tokio::spawn(async move {
            let mut every = tokio::time::interval(Duration::from_millis(topics_server_agents_around::terminals::sse_ping::SSE_PING_MS));
            every.tick().await;
            loop {
                every.tick().await;
                if chunks.send(topics_server_agents_around::terminals::sse_ping::PING.to_vec()).is_err() {
                    break;
                }
            }
        })
    };
    let nudge = {
        let (out, reader) = (chunks.clone(), chunks.clone());
        SseNudge::new(move |line| drop(out.send(line.to_vec())), move || !reader.is_closed(), None)
    };
    {
        let mut live = lock(&ports.live);
        live.inbox = Some(inbox.clone());
        live.sse = Some(chunks);
        live.nudge = Some(nudge);
        live.ping = Some(ping);
        let stopping = ports.app.services.find::<crate::wire::chat::Stopping>().unwrap_or_default();
        live.handler = Some(provider_handler(inbox.clone(), stopping));
    }
    {
        let mut turns = lock(&state.turns);
        turns.retain(|t| !t.1.is_closed());
        turns.push((scope.session_key.clone(), inbox));
    }
    let ports = Arc::new(ports);
    let session_key = scope.session_key.clone();
    let input = stream_input(&ports, &scope);
    let stream = ChatStream::start(ports.clone() as Arc<dyn StreamPorts>, input, Windows::from_env());
    let row_id = stream.row_id().to_string();
    // The stream is registered: the gate asks it from here on.
    scope.opening = None;
    // The message that carries an owed answer has its stream.
    let carry = scope.carry.as_ref().and_then(super::approvals::relay::carry_of);
    if let (Some(relay), Some(carry)) = (ports.app.services.find::<topics_server_chat_around::answer_relay::AnswerRelay>(), carry) {
        relay.mark_turn_started(&carry);
    }
    let _ = answer.send(sse_response(api::sse_body(body)));
    hold_send(&scope).await;
    // A message sent again keeps its row: that is the turn's, whatever came after it.
    let resumed_row = scope.body["resumeRow"].as_str().map(str::to_string);
    let turn_id = ports.db("turn id", |db| db.query_row("SELECT parent_id FROM messages WHERE id = ?", [&row_id], |r| r.get::<_, Option<String>>(0))).flatten();
    let turn_id = resumed_row.or(turn_id);
    let plan = api::prepare_send(&*ports, &scope, &envelope, &row_id, turn_id.as_deref()).await;
    let handler = lock(&ports.live).handler.clone();
    // On a task of the runtime: whatever clocks the provider keeps die quietly
    // with it, and `None` tells the loop that it did.
    let sending = tokio::spawn(send(provider, handler, plan.clone(), session_key, row_id));
    let sending = async { sending.await.ok() };
    drive_turn(stream, &*ports, scope, plan, sending, received).await;
    ports.close_sse();
}

/// Test seam (`TOPICS_E2E`): while the named file exists, a turn that carries
/// waiting messages stops between their rows and the send, so a test can kill
/// the server there.
async fn hold_send(scope: &TurnScope) {
    let Some(file) = std::env::var_os("TOPICS_E2E_HOLD_SEND").filter(|_| std::env::var_os("TOPICS_E2E").is_some() && scope.batch.is_some()) else { return };
    while std::path::Path::new(&file).exists() {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// A provider without a live stream: one HTTP answer, piped or whole.
async fn http_fallback(ports: Ports, scope: TurnScope, messages: Value) -> Response {
    // Tool events and a stop reach the piped reply through this inbox.
    let (inbox, received) = unbounded_channel();
    lock(&ports.live).inbox = Some(inbox);
    let answered = api::run_http_fallback(&ports, &scope, &messages).await;
    // The model answered: the listed messages the turn holds reached it.
    if let (Ok(_), Some(batch)) = (&answered, &scope.batch) {
        batch.confirm();
    }
    let (row, http) = {
        let mut live = lock(&ports.live);
        (live.gateway.take(), live.http.take())
    };
    match (answered, row, http) {
        (Err(failed), ..) => respond(failed.answer()),
        (Ok(_), Some(row), Some(http)) => sse_response(gateway::fallback_pipe(ports, scope, row, http, received)),
        (Ok(reply), ..) => respond(reply),
    }
}

fn stream_input(ports: &Ports, scope: &TurnScope) -> api::TurnInput {
    api::TurnInput {
        session_key: scope.session_key.clone(),
        topic: scope.matched_topic.clone(),
        body: scope.body.clone(),
        provider_name: scope.topic_provider.name.clone(),
        override_model: scope.override_model.clone(),
        spawned_model: scope.spawned_model.clone(),
        explicit_provider: scope.explicit_provider.as_ref().map(|p| p.name.clone()),
        forced_global_provider: scope.forced_global_provider.is_some(),
        global_orchestrator: scope.global_orchestrator,
        is_woken: scope.is_woken,
        is_reattach: scope.is_reattach,
        resume_attempt: u32::try_from(scope.resume_attempt).unwrap_or(0),
        dispatched: scope.dispatched,
        board_agent_turn: scope.board_agent_turn,
        sent_by_person: scope.sent_by_person,
        internal_request: ports.internal,
        idempotency_key: scope.idempotency_key.clone().map_or(Value::Null, Value::String),
        sent_epoch: None,
        has_browser_service: topics_server_chat_api::ports::IntakePort::has_browser_service(ports),
        has_hooks: ports.app.services.find::<topics_server_shared::services::lifecycle_hooks::LifecycleHooks>().is_some(),
        native_child_chat: scope.native_child_chat,
        checkpoint_mark: scope.turn_checkpoint_mark.as_ref().map(|(project, label)| json!({ "projectPath": project, "label": label })),
        workspace_dir: topics_server_core::dirs::home().to_string_lossy().into_owned(),
    }
}

/// A message the machine ceiling held, listed again after a restart: the chat's
/// next turn carries it with the others.
pub(crate) fn hold_in_line(app: &App, session_key: &str, payload: &str, sender: Option<&Value>) {
    let Ok(mut body) = serde_json::from_str::<Value>(payload) else { return };
    let last = body["messages"].as_array().and_then(|m| m.last()).cloned().unwrap_or(Value::Null);
    let (Some(text), Some(key)) = (last["content"].as_str().filter(|_| last["role"] == "user"), body["clientMessageId"].as_str()) else { return };
    let (text, key) = (text.to_string(), key.to_string());
    // Its row is written: listed already, or a turn has read it.
    let stored = app.ctx.db.read_blocking(|db| {
        db.query_row("SELECT EXISTS(SELECT 1 FROM messages WHERE session_key = ?1 AND client_message_id = ?2)", [session_key, key.as_str()], |r| r.get::<_, bool>(0))
    });
    if stored.unwrap_or(false) {
        return;
    }
    if text.trim().starts_with('/') || !body["questionAnswer"].is_null() || !body["scheduledJob"].is_null() || !body["hookNudge"].is_null() {
        return;
    }
    if let Some(body) = body.as_object_mut() {
        body.remove("messages");
        body.remove("modelText");
    }
    let waiting = Waiting { id: key.clone(), key, text, author: None, sender: sender.cloned().unwrap_or_else(|| json!({})), body, volatile: true, ..Waiting::default() };
    if let Some(steer) = app.services.find::<TurnSteer>() {
        steer.in_line(session_key, &waiting.id);
    }
    // The ceiling keeps it on disk: this entry is only in memory.
    let _ = router_state(app).intake.room.join(session_key, waiting);
}

/// A message the server holds is about to be sent: in line first, so a busy
/// chat carries it with the others and nothing has to post it meanwhile. Not in
/// a coordinator chat, whose turns take nobody along. Not while its project is
/// paused either: the gate lists it then, with its row, when it is posted.
pub(crate) fn list_released(app: &Arc<App>, session_key: &str, payload: &str, sender: Option<&Value>) {
    around::blocking(|| {
        let Ok(ports) = Ports::new(app.clone(), HeaderMap::new(), None, false, false) else { return };
        if let Some(topic) = ports.topic_by_session_key(session_key) {
            if topic["id"].as_str().is_some_and(|id| ports.is_global_orchestrator_topic(id)) {
                return;
            }
            let paused = ports.project_id_of_topic(topic["id"].as_str()).filter(|p| !p.is_empty()).is_some_and(|project| {
                !ports.turn_gate_allowed(&json!({ "kind": "automation", "source": "agent-chat" }), &project)
            });
            if paused {
                return;
            }
        }
        hold_in_line(app, session_key, payload, sender);
    });
}

/// A held message that is not going to be sent leaves the line too.
pub(crate) fn drop_from_line(app: &App, session_key: &str, body: &Value) {
    if let Some(key) = body["clientMessageId"].as_str() {
        router_state(app).intake.room.leave(session_key, key);
    }
}

async fn abort_route(app: Arc<App>, ctx: Ctx, req: Request) -> Response {
    let (head, body) = req.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, 1024 * 1024).await else { return Reply::error(413, "body too large") };
    let device = head.extensions.get::<Caller>().unwrap_or(&ctx.caller).device.clone();
    let internal = head.extensions.get::<ServerBuilt>().is_some();
    abort(app, head.headers, internal, device, bytes).await
}

pub(super) async fn abort(app: Arc<App>, headers: HeaderMap, internal: bool, device: Option<String>, bytes: Bytes) -> Response {
    let done = tokio::task::spawn_blocking(move || {
        let ports = Ports::new(app, headers.clone(), device, false, internal)?;
        topics_server_chat_api::sessions::abort::abort(&ports, "POST", "/api/chat/abort", &headers, &bytes)
            .map(|answer| answer.into_response())
            .ok_or_else(|| "the abort route did not answer".to_string())
    })
    .await;
    match done {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => respond(api::Answer::Thrown(error)),
        Err(error) => Reply::error(500, &error.to_string()),
    }
}

/// The Stop button on a chat, pressed by the server for a person's gesture that
/// takes the place of the chat away. A chat with nothing to stop stays as it is.
pub(crate) async fn stop_for_person(app: &Arc<App>, session_key: &str) {
    let body = json!({ "sessionKey": session_key }).to_string();
    let answer = abort(app.clone(), HeaderMap::new(), false, None, Bytes::from(body)).await;
    if !answer.status().is_success() {
        eprintln!("[chat] {session_key}: its turn could not be stopped: HTTP {}", answer.status());
    }
}

async fn steer_route(app: Arc<App>, query: Option<String>) -> Response {
    let query = query.as_deref().map(url_pairs).unwrap_or_default();
    let value = |name: &str| query.iter().find(|p| p.0 == name).map_or("", |p| p.1.as_str());
    let Some(steer) = app.services.find::<TurnSteer>() else { return respond(api::Answer::Thrown("not wired: server-chat::TurnSteer".into())) };
    // Without an id the question is whether the running turn takes messages at all.
    if value("id").is_empty() {
        return Reply::json_status(200, json!({ "accepting": steer.takes(value("sessionKey")) }));
    }
    let (key, id) = (value("sessionKey"), value("id"));
    let state_of = |id: &str| steer.state(key, id).map(|state| state.to_json());
    let followed = state_of(id).or_else(|| {
        let ports = Ports::new(app.clone(), HeaderMap::new(), None, false, false)
            .inspect_err(|error| eprintln!("[chat] {key}: the message cannot be looked up: {error}"))
            .ok()?;
        api::followed_by_key(&router_state(&app).intake.room, state_of, |id| ports.row_stored_under_key(key, id), key, id)
    });
    match followed {
        Some(state) => Reply::json_status(200, state),
        None => Reply::json_status(404, json!({ "error": "unknown steer id", "code": "steer_unknown" })),
    }
}

/// A provider's payload as the JSON Bun passes around. (A macro: this crate does not name `serde`.)
macro_rules! wire {
    ($value:expr) => {
        serde_json::to_value($value).unwrap_or(Value::Null)
    };
}

/// One provider callback as the turn engine reads it.
fn turn_event(event: StreamEvent) -> ProviderEvent {
    match event {
        StreamEvent::TextDelta { text, .. } => ProviderEvent::TextDelta(text),
        StreamEvent::ThinkingDelta { text } => ProviderEvent::ThinkingDelta(text),
        StreamEvent::ThinkingStart => ProviderEvent::ThinkingStart,
        StreamEvent::ThinkingEnd => ProviderEvent::ThinkingEnd,
        StreamEvent::ToolStart { tool_call_id, name, args } => ProviderEvent::ToolStart { id: tool_call_id, name, args: args.map(Value::Object) },
        StreamEvent::ToolExecStart { tool_call_id } => ProviderEvent::ToolExecStart { id: tool_call_id },
        StreamEvent::ToolUpdate { tool_call_id, partial_result } => ProviderEvent::ToolUpdate { id: tool_call_id, partial: partial_result },
        StreamEvent::ToolArgsUpdate { tool_call_id, args, partial } => ProviderEvent::ToolArgsUpdate { id: tool_call_id, args: Value::Object(args), partial: partial.unwrap_or(false) },
        StreamEvent::ToolActivity { .. } => ProviderEvent::ToolActivity,
        StreamEvent::Retry(info) => ProviderEvent::Retry(wire!(info)),
        // Bun's route has no `onRefused`: the reason comes back as the turn's end.
        StreamEvent::Refused { .. } => ProviderEvent::ToolActivity,
        StreamEvent::ToolResult { tool_call_id, result, is_error } => ProviderEvent::ToolResult { id: tool_call_id, result, is_error: is_error.unwrap_or(false) },
        StreamEvent::ToolUsage { tool_call_id, usage } => ProviderEvent::ToolUsage { id: tool_call_id, usage: wire!(usage) },
        StreamEvent::SubAgentUpdate { parent_tool_call_id, snapshot } => ProviderEvent::SubAgentUpdate { parent_id: parent_tool_call_id, snapshot: wire!(snapshot) },
        StreamEvent::UserInputRequired { tool_call_id, schema, .. } => ProviderEvent::UserInputRequired { id: tool_call_id, schema: wire!(schema) },
        StreamEvent::Compaction { marker } => ProviderEvent::Compaction(wire!(marker)),
        StreamEvent::CommandAnswer(answer) => ProviderEvent::CommandAnswer(wire!(answer)),
        StreamEvent::ContextSize { tokens, model, window_tokens } => ProviderEvent::ContextSize { tokens, model, window: window_tokens },
        StreamEvent::CallUsage { usage } => ProviderEvent::CallUsage(wire!(usage)),
        StreamEvent::Plan { steps } => ProviderEvent::Plan(wire!(steps)),
        StreamEvent::Done { message } => ProviderEvent::Done(message.map_or_else(|| json!({}), |m| wire!(m))),
        StreamEvent::Error { error } => ProviderEvent::Error(error),
        StreamEvent::Aborted { message } => ProviderEvent::Aborted(message.map_or_else(|| json!({}), |m| wire!(m))),
    }
}

/// A turn aborted with no cause while the server stops was cut by the restart:
/// without one its row would read as a plain cut, and nothing would resume it.
/// (Bun writes the plain cut for the engines that run inside the process.)
fn cut_by_stop(event: StreamEvent, stopping: &Stopping) -> StreamEvent {
    let StreamEvent::Aborted { message } = event else { return event };
    let mut message = message.unwrap_or_default();
    if message.turn_end.is_none() && stopping.0.load(Ordering::SeqCst) {
        message.turn_end = serde_json::from_value(json!({ "end": "cancelled", "cause": "server-shutdown" })).ok();
    }
    StreamEvent::Aborted { message: Some(message) }
}

/// The handler a provider is given: it only queues, the turn's own task writes.
pub(super) fn provider_handler(inbox: UnboundedSender<TurnMessage>, stopping: Arc<Stopping>) -> Handler {
    Arc::new(move |event| {
        // A closed inbox is a turn that is over: a late event has no row to go to.
        let _ = inbox.send(TurnMessage::Provider(turn_event(cut_by_stop(event, &stopping))));
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_text_piece_reaches_the_turn_in_order() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let handler = provider_handler(tx, Arc::default());
        for piece in ["one ", "two ", "two "] {
            handler.event(StreamEvent::TextDelta { text: piece.into(), full_text: String::new() });
        }
        let mut got = Vec::new();
        while let Ok(TurnMessage::Provider(ProviderEvent::TextDelta(text))) = rx.try_recv() {
            got.push(text);
        }
        assert_eq!(got, ["one ", "two ", "two "]);
    }
}
