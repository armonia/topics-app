//! The provider: one agent process, its sessions, its turns.
//!
//! Every task of an agent runs on one thread of its own, opened at the first
//! turn. The order of the events is part of the contract, and it is the order
//! of a single-threaded server: what an agent writes after an answer must not
//! overtake the turn that answer closes, whatever runtime the caller has.

mod connection;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::sync::{oneshot, Notify};

use super::agents::AgentSpec;
use super::config_options::{apply_effort, apply_model, current_model_from, parse_model_options, Applied, Unsupported};
use super::diagnostic::{build_diagnostic, DiagnosticInput, VersionMismatch};
use super::helpers::{cancelled_by, flatten_messages, is_stop_reason, lock, ChatMessage};
use super::js;
use super::jsonrpc::{JsonRpcPeer, RpcError, RpcResult};
use super::process::{probe_binary, resolve_binary, ChildHandle, Env, Probe};
use super::session_store::{session_matches_cwd, ProviderSession};
use super::translate::{translate_session_update, TranslateState, Translated};
use super::{AcpHost, Limits};
use crate::provider::{Event, EventSink, Provider, SendOptions, SendReceipt};
use connection::AgentThread;

/// The version we speak. ACP v1 is the stable one.
pub const PROTOCOL_VERSION: u32 = 1;
const PROMPT_TIMEOUT: &str = "ACP_PROMPT_TIMEOUT";

const CAPABILITIES: &[&str] = &["streaming", "tools", "thinking", "sessions", "abort", "coding-tasks"];

/// One external agent. Dropping it ends its process.
pub struct AcpProvider {
    inner: Arc<Inner>,
    thread: Mutex<Option<AgentThread>>,
}

struct Inner {
    config: AgentSpec,
    /// Where the agent works when the chat has no folder of its own.
    default_workspace: Option<String>,
    env: Env,
    limits: Limits,
    host: Arc<dyn AcpHost>,
    core: Mutex<Core>,
}

#[derive(Default)]
struct Core {
    connection: Option<Connection>,
    stopped: bool,
    missing_logged: bool,
    agent_capabilities: Value,
    unsupported: Unsupported,
    /// What the agent announced, never what we asked for.
    known_models: Vec<String>,
    active_model: Option<String>,
    /// It lasts until `start`: the same binary would answer the same number.
    version_mismatch: Option<VersionMismatch>,
    sessions: HashMap<String, Arc<Session>>,
    /// The agent's session id to the chat's key.
    by_session_id: HashMap<String, String>,
    /// The prompt waiting for the one before it, so that a Stop reaches it.
    waiting: HashMap<String, Arc<Ticket>>,
}

#[derive(Clone)]
struct Connection {
    peer: Arc<JsonRpcPeer>,
    child: Arc<ChildHandle>,
}

struct Session {
    id: String,
    cwd: String,
    turn: Mutex<Turn>,
}

#[derive(Default)]
struct Turn {
    sink: Option<Arc<dyn EventSink>>,
    translate: TranslateState,
    full_text: String,
    /// Who asked for the stop: the `cancelled` that comes back is ours.
    aborting: Option<String>,
    in_flight: bool,
    /// The request itself, until the agent answers it: neither a timeout nor a Stop ends it.
    prompt: Option<Arc<Settled>>,
    /// The last we asked for, so as not to ask at every turn.
    model: Option<String>,
    effort: Option<String>,
}

/// Something that happens once, with any number of waiters.
#[derive(Default)]
struct Settled {
    done: Mutex<bool>,
    wake: Notify,
}

impl Settled {
    fn set(&self) {
        *lock(&self.done) = true;
        self.wake.notify_waiters();
    }

    fn is_set(&self) -> bool {
        *lock(&self.done)
    }

    async fn wait(&self) {
        let wake = self.wake.notified();
        tokio::pin!(wake);
        wake.as_mut().enable();
        if !self.is_set() {
            wake.await;
        }
    }
}

type Ticket = Settled;

impl AcpProvider {
    /// `env` is the server's environment: the agent sees only the allowed part
    /// of it, plus what `config` adds.
    pub fn new(
        config: AgentSpec,
        default_workspace: Option<String>,
        env: Env,
        limits: Limits,
        host: Arc<dyn AcpHost>,
    ) -> Self {
        let inner = Inner { config, default_workspace, env, limits, host, core: Mutex::default() };
        AcpProvider { inner: Arc::new(inner), thread: Mutex::default() }
    }

    async fn run<T: Send + 'static>(
        &self,
        work: impl std::future::Future<Output = Result<T, String>> + Send + 'static,
    ) -> Result<T, String> {
        let task = {
            let mut thread = lock(&self.thread);
            if thread.is_none() {
                *thread = Some(AgentThread::open(&self.inner.config.name).map_err(|error| error.to_string())?);
            }
            thread.as_ref().map(|thread| thread.runtime.spawn(work))
        };
        match task {
            Some(task) => task.await.unwrap_or_else(|error| Err(error.to_string())),
            None => Err("ACP_PROVIDER_STOPPED".to_owned()),
        }
    }

    /// `/clear`: forgets the agent's session, in memory and on disk, so that the
    /// next prompt opens a new one. The prompt still running is cancelled and
    /// the one queued behind it is dropped.
    pub fn reset_session(&self, session_key: &str) {
        let session = {
            let mut core = lock(&self.inner.core);
            if let Some(ticket) = core.waiting.get(session_key) {
                ticket.set();
            }
            let session = core.sessions.remove(session_key);
            if let Some(session) = &session {
                core.by_session_id.remove(&session.id);
            }
            session
        };
        if let Some(session) = session {
            if lock(&session.turn).prompt.is_some() {
                self.inner.cancel(&session, "user", false);
            }
        }
        self.inner.host.forget_session(&self.inner.config.name, session_key);
    }

    /// Whether this chat is served here: "is the turn alive?" is only for its owner.
    pub fn owns_session(&self, session_key: &str) -> bool {
        lock(&self.inner.core).sessions.contains_key(session_key)
    }

    /// Whether a prompt of this chat is still in flight.
    pub fn has_pending_send(&self, session_key: &str) -> bool {
        let session = lock(&self.inner.core).sessions.get(session_key).cloned();
        session.is_some_and(|session| lock(&session.turn).in_flight)
    }

    /// The health of the one process behind all the sessions.
    pub fn is_turn_process_alive(&self) -> bool {
        lock(&self.inner.core).connection.as_ref().is_some_and(|c| c.child.is_alive())
    }

    /// The models the agent declared: none before the first session.
    pub fn list_models(&self) -> Vec<String> {
        lock(&self.inner.core).known_models.clone()
    }

    /// The model the agent says it runs on.
    pub fn default_model(&self) -> Option<String> {
        lock(&self.inner.core).active_model.clone()
    }

    /// One answer with no stream, on a throwaway session: titles and digests
    /// must not enter the context of a chat.
    pub async fn complete(&self, messages: &[ChatMessage], model: Option<&str>) -> Result<String, String> {
        let (inner, text, model) = (self.inner.clone(), flatten_messages(messages), model.map(str::to_owned));
        self.run(async move { inner.complete(text, model).await }).await
    }
}

#[async_trait]
impl Provider for AcpProvider {
    fn name(&self) -> &str {
        &self.inner.config.name
    }

    fn capabilities(&self) -> &[&'static str] {
        let count = if self.name() == "jcode" { CAPABILITIES.len() } else { CAPABILITIES.len() - 1 };
        CAPABILITIES.get(..count).unwrap_or(CAPABILITIES)
    }

    /// "Can we serve a chat?", not "is there a process now": it starts at the first turn.
    fn connected(&self) -> bool {
        let core = lock(&self.inner.core);
        if core.stopped || core.version_mismatch.is_some() {
            return false;
        }
        match &core.connection {
            Some(connection) => connection.child.is_alive(),
            None => self.inner.binary().is_some(),
        }
    }

    fn start(&self) {
        let missing = self.inner.binary().is_none();
        let warn = {
            let mut core = lock(&self.inner.core);
            core.stopped = false;
            core.version_mismatch = None;
            let warn = missing && !core.missing_logged;
            core.missing_logged |= missing;
            warn
        };
        if warn {
            self.inner.warn(&format!("eseguibile \"{}\" non trovato nel PATH", self.inner.config.command));
        }
    }

    async fn stop(&self) {
        lock(&self.inner.core).stopped = true;
        if let Some(child) = self.inner.teardown("ACP_PROVIDER_STOPPED") {
            child.exited(self.inner.limits.kill_grace + Duration::from_millis(500)).await;
        }
    }

    /// Resolves when the turn is over. The first poll is what puts the prompt in
    /// line behind the one before it.
    async fn send_chat(
        &self,
        session_key: &str,
        message: &str,
        sink: Arc<dyn EventSink>,
        options: SendOptions,
    ) -> Result<SendReceipt, String> {
        let queued = self.inner.queue(session_key);
        let (inner, key, message) = (self.inner.clone(), session_key.to_owned(), message.to_owned());
        let failed = sink.clone();
        let sent = self.run(async move {
            if let Some((prompt, ticket)) = queued {
                inner.wait_in_line(&key, &prompt, &ticket).await;
                if ticket.is_set() {
                    return Ok(SendReceipt { run_id: None, not_sent: Some(true) });
                }
            }
            inner.turn(&key, message, sink, options.model.as_deref()).await;
            Ok(SendReceipt::default())
        });
        match sent.await {
            Ok(receipt) => Ok(receipt),
            Err(error) => {
                failed.emit(Event::Error { error });
                Ok(SendReceipt::default())
            }
        }
    }

    async fn abort(&self, session_key: &str, reason: &str) {
        let session = {
            let core = lock(&self.inner.core);
            // A prompt waiting for the one before it is the turn being stopped: it is never sent.
            if let Some(ticket) = core.waiting.get(session_key) {
                ticket.set();
            }
            core.sessions.get(session_key).cloned()
        };
        if let Some(session) = session {
            self.inner.cancel(&session, reason, true);
        }
    }

    async fn diagnose(&self) -> Value {
        let bin = self.inner.binary();
        let probe = match &bin {
            Some(bin) => probe_binary(bin, &self.inner.env).await,
            None => Probe::default(),
        };
        let core = lock(&self.inner.core);
        build_diagnostic(DiagnosticInput {
            name: &self.inner.config.name,
            command: &self.inner.config.command,
            bin: bin.as_deref(),
            probe,
            connected: core.connection.is_some(),
            protocol_version: PROTOCOL_VERSION,
            version_mismatch: core.version_mismatch.as_ref(),
        })
    }
}

impl Inner {
    fn warn(&self, message: &str) {
        self.host.warn(&format!("[ACP:{}] {message}", self.config.name));
    }

    fn binary(&self) -> Option<String> {
        resolve_binary(&self.config.command, &self.env)
    }

    fn default_cwd(&self) -> String {
        let configured = self.default_workspace.as_deref().filter(|dir| !dir.is_empty());
        configured.or_else(|| self.env.get("HOME")).unwrap_or("/tmp").to_owned()
    }

    fn peer(&self) -> Option<Arc<JsonRpcPeer>> {
        lock(&self.core).connection.as_ref().map(|c| c.peer.clone())
    }

    /// A notification, not a request: the agent confirms with `stopReason:
    /// "cancelled"` on the prompt still in flight. Unless `anew`, the first
    /// reason given stays.
    fn cancel(&self, session: &Session, reason: &str, anew: bool) {
        {
            let mut turn = lock(&session.turn);
            if anew || turn.aborting.is_none() {
                turn.aborting = Some(reason.to_owned());
            }
        }
        if let Some(peer) = self.peer() {
            peer.notify("session/cancel", Some(json!({ "sessionId": session.id })));
        }
    }

    // Sessions

    /// The session of this chat: the live one, the remembered one when the agent
    /// can load it, or a new one.
    async fn ensure_session(&self, peer: &JsonRpcPeer, session_key: &str) -> Result<Arc<Session>, String> {
        if let Some(session) = lock(&self.core).sessions.get(session_key) {
            return Ok(session.clone());
        }
        let name = &self.config.name;
        let cwd = self.host.workspace(session_key).filter(|dir| !dir.is_empty()).unwrap_or_else(|| self.default_cwd());
        let remembered = self.host.remembered_session(name, session_key).filter(|session| {
            let usable = session_matches_cwd(session, Some(&cwd));
            if !usable {
                self.host.forget_session(name, session_key);
            }
            usable && !session.provider_session_id.is_empty()
        });
        if let Some(ProviderSession { provider_session_id: id, .. }) = remembered.filter(|_| self.can_load_session()) {
            let params = json!({ "sessionId": id, "cwd": cwd, "mcpServers": [] });
            match peer.request("session/load", Some(params)).await {
                Ok(_) => return Ok(self.register(session_key, &id, cwd)),
                Err(error) => {
                    self.warn(&format!("session/load fallita, ne apro una nuova: {}", error.message()));
                    self.host.forget_session(name, session_key);
                }
            }
        }
        let id = self.new_session(peer, &cwd).await?;
        let session = ProviderSession { provider_session_id: id, cwd: Some(cwd.clone()) };
        if let Err(error) = self.host.remember_session(name, session_key, &session) {
            // The chat works; its context is lost at the next restart.
            self.warn(&format!("non ho potuto ricordare la sessione: {error}"));
        }
        Ok(self.register(session_key, &session.provider_session_id, cwd))
    }

    async fn new_session(&self, peer: &JsonRpcPeer, cwd: &str) -> Result<String, String> {
        let request = peer.request("session/new", Some(json!({ "cwd": cwd, "mcpServers": [] })));
        let res = request.await.map_err(message)?;
        let id = js::text(&res, "sessionId");
        if id.is_empty() {
            return Err("ACP_NO_SESSION_ID".to_owned());
        }
        self.absorb_config(&res);
        Ok(id.to_owned())
    }

    fn register(&self, session_key: &str, id: &str, cwd: String) -> Arc<Session> {
        let session = Arc::new(Session { id: id.to_owned(), cwd, turn: Mutex::default() });
        let mut core = lock(&self.core);
        core.sessions.insert(session_key.to_owned(), session.clone());
        core.by_session_id.insert(id.to_owned(), session_key.to_owned());
        session
    }

    fn can_load_session(&self) -> bool {
        let core = lock(&self.core);
        let capabilities = &core.agent_capabilities;
        capabilities.get("loadSession") == Some(&Value::Bool(true))
            || capabilities.get("session").is_some_and(|session| session.get("load").is_some())
    }

    fn absorb_config(&self, res: &Value) {
        let mut core = lock(&self.core);
        if let Some(names) = parse_model_options(res) {
            core.known_models = names;
        }
        if let Some(model) = current_model_from(res) {
            core.active_model = Some(model);
        }
    }

    async fn apply_model(&self, peer: &JsonRpcPeer, session: &Session, model: Option<&str>) {
        let current = lock(&session.turn).model.clone();
        let (known, mut unsupported) = {
            let core = lock(&self.core);
            (core.known_models.clone(), core.unsupported)
        };
        let agent = (self.config.name.as_str(), session.id.as_str());
        let asked = (model, current.as_deref());
        match apply_model(peer, agent, asked, &known, &mut unsupported, self.limits.set_option).await {
            Applied::Skipped => {}
            Applied::Accepted(res) => {
                self.absorb_config(&res);
                lock(&session.turn).model = current_model_from(&res).or_else(|| model.map(str::to_owned));
            }
            Applied::Warned(line) => self.host.warn(&line),
        }
        lock(&self.core).unsupported.model |= unsupported.model;
    }

    async fn apply_effort(&self, peer: &JsonRpcPeer, session: &Session, session_key: &str) {
        let mut unsupported = lock(&self.core).unsupported;
        if unsupported.effort {
            return;
        }
        let effort = self.host.effort(session_key).map(|effort| js::trim(&effort).to_owned());
        let current = lock(&session.turn).effort.clone();
        let agent = (self.config.name.as_str(), session.id.as_str());
        let asked = (effort.as_deref(), current.as_deref());
        let applied = apply_effort(peer, agent, asked, &mut unsupported, self.limits.set_option).await;
        lock(&self.core).unsupported.effort |= unsupported.effort;
        if let Applied::Warned(line) = &applied {
            self.host.warn(line);
        }
        if applied != Applied::Skipped && !unsupported.effort {
            lock(&session.turn).effort = effort;
        }
    }

    // Turns

    /// One prompt per session at a time. After a Stop or a timeout the previous
    /// one still runs until the agent answers the cancel: sent now, the two
    /// would run together and the tail of the first would land in the second.
    fn queue(&self, session_key: &str) -> Option<(Arc<Settled>, Arc<Ticket>)> {
        let session = lock(&self.core).sessions.get(session_key).cloned()?;
        let (prompt, asked) = {
            let turn = lock(&session.turn);
            (turn.prompt.clone()?, turn.aborting.is_some())
        };
        let ticket = Arc::new(Ticket::default());
        lock(&self.core).waiting.insert(session_key.to_owned(), ticket.clone());
        if !asked {
            self.cancel(&session, "superseded", false);
        }
        Some((prompt, ticket))
    }

    async fn wait_in_line(&self, session_key: &str, prompt: &Settled, ticket: &Arc<Ticket>) {
        tokio::select! {
            _ = prompt.wait() => {}
            _ = ticket.wait() => {}
            _ = tokio::time::sleep(self.limits.previous_prompt) => {}
        }
        let mut core = lock(&self.core);
        if core.waiting.get(session_key).is_some_and(|waiting| Arc::ptr_eq(waiting, ticket)) {
            core.waiting.remove(session_key);
        }
    }

    async fn turn(self: &Arc<Self>, session_key: &str, text: String, sink: Arc<dyn EventSink>, model: Option<&str>) {
        let mut session = None;
        let outcome = self.prompt(session_key, text, &sink, model, &mut session).await;
        let (full_text, asked) = match &session {
            Some(session) => {
                let mut turn = lock(&session.turn);
                turn.in_flight = false;
                (turn.full_text.clone(), turn.aborting.clone())
            }
            None => Default::default(),
        };
        let error = match outcome {
            Ok(answer) => {
                let end = Some(js::text(&answer, "stopReason")).filter(|r| is_stop_reason(r)).unwrap_or("end_turn");
                let cancelled = end == "cancelled";
                // With no cause when nobody asked: it is not a person's Stop.
                let end = match asked.filter(|_| cancelled) {
                    Some(cause) => json!({ "end": end, "cause": cause }),
                    None => json!({ "end": end }),
                };
                let message = Some(json!({ "result": full_text, "turnEnd": end }));
                sink.emit(if cancelled { Event::Aborted { message } } else { Event::Done { message } });
                return;
            }
            Err(error) => error,
        };
        // The cap closes the turn, not the prompt: the agent is told to stop, and
        // what it still says does not reach a turn the chat shows as over.
        if let Some(session) = session.filter(|_| error == PROMPT_TIMEOUT) {
            if lock(&session.turn).prompt.is_some() {
                if asked.is_none() {
                    self.cancel(&session, "wall-clock", false);
                }
                let mut turn = lock(&session.turn);
                if turn.sink.as_ref().is_some_and(|current| Arc::ptr_eq(current, &sink)) {
                    turn.sink = None;
                }
            }
        }
        sink.emit(match cancelled_by(&error, asked.as_deref()) {
            Some(end) => Event::Aborted { message: Some(json!({ "result": full_text, "turnEnd": end })) },
            None => Event::Error { error },
        });
    }

    async fn prompt(
        self: &Arc<Self>,
        session_key: &str,
        text: String,
        sink: &Arc<dyn EventSink>,
        model: Option<&str>,
        opened: &mut Option<Arc<Session>>,
    ) -> Result<Value, String> {
        let peer = self.ensure_connection().await?;
        let session = self.ensure_session(&peer, session_key).await?;
        *opened = Some(session.clone());
        // Before the prompt: after it, the choice would be for the next turn.
        self.apply_model(&peer, &session, model).await;
        self.apply_effort(&peer, &session, session_key).await;

        let settled = Arc::new(Settled::default());
        {
            let mut turn = lock(&session.turn);
            turn.sink = Some(sink.clone());
            turn.full_text.clear();
            turn.aborting = None;
            turn.in_flight = true;
            turn.prompt = Some(settled.clone());
        }
        let request = peer.request("session/prompt", Some(prompt_params(&session.id, &text)));
        let (answer, wait) = oneshot::channel();
        tokio::spawn(async move {
            let _ = answer.send(request.await);
            {
                let mut turn = lock(&session.turn);
                if turn.prompt.as_ref().is_some_and(|prompt| Arc::ptr_eq(prompt, &settled)) {
                    turn.prompt = None;
                }
            }
            settled.set();
        });
        match tokio::time::timeout(self.limits.prompt, wait).await {
            Ok(answer) => answer.unwrap_or_else(|_| Err(RpcError::Local("ACP_CONNECTION_CLOSED".to_owned()))).map_err(message),
            Err(_) => Err(PROMPT_TIMEOUT.to_owned()),
        }
    }

    async fn complete(self: &Arc<Self>, text: String, model: Option<String>) -> Result<String, String> {
        let peer = self.ensure_connection().await?;
        let cwd = self.default_cwd();
        let id = self.new_session(&peer, &cwd).await?;
        let key = format!("__complete__:{id}");
        let session = self.register(&key, &id, cwd);
        self.apply_model(&peer, &session, model.as_deref()).await;
        lock(&session.turn).sink = Some(Arc::new(|_: Event| {}));

        let request = peer.request("session/prompt", Some(prompt_params(&id, &text)));
        let answer: RpcResult = tokio::time::timeout(self.limits.prompt, request)
            .await
            .unwrap_or_else(|_| Err(RpcError::Local(PROMPT_TIMEOUT.to_owned())));
        if answer.as_ref().is_err_and(|error| error.message() == PROMPT_TIMEOUT) {
            peer.notify("session/cancel", Some(json!({ "sessionId": id })));
        }
        {
            let mut core = lock(&self.core);
            core.sessions.remove(&key);
            core.by_session_id.remove(&id);
        }
        answer.map_err(message)?;
        let text = std::mem::take(&mut lock(&session.turn).full_text);
        Ok(text)
    }

    // Events

    fn session_update(&self, params: &Value) {
        let found = {
            let core = lock(&self.core);
            core.by_session_id
                .get(js::text(params, "sessionId"))
                .and_then(|key| Some((key.clone(), core.sessions.get(key)?.clone())))
        };
        let Some((session_key, session)) = found else { return };
        let update = params.get("update").unwrap_or(&Value::Null);
        let (sink, translated) = {
            let mut turn = lock(&session.turn);
            // The commands are announced before any turn: they are kept for the
            // menu, everything else needs somebody listening.
            if turn.sink.is_none() && js::text(update, "sessionUpdate") != "available_commands_update" {
                return;
            }
            (turn.sink.clone(), translate_session_update(update, &mut turn.translate))
        };
        for event in translated {
            let event = match event {
                Translated::Commands { commands } => {
                    self.host.engine_commands(&session_key, &commands, &self.config.name, &session.cwd);
                    continue;
                }
                Translated::Text { text } => {
                    let mut turn = lock(&session.turn);
                    turn.full_text.push_str(&text);
                    Event::TextDelta { text, full_text: turn.full_text.clone() }
                }
                Translated::Thinking { text } => Event::ThinkingDelta { text },
                Translated::ToolStart { tool_call_id, name, args } => Event::ToolStart { tool_call_id, name, args },
                Translated::ToolArgs { tool_call_id, args } => Event::ToolArgsUpdate { tool_call_id, args, update: None },
                Translated::ToolUpdate { tool_call_id, partial_result } => {
                    Event::ToolUpdate { tool_call_id, partial_result }
                }
                Translated::ToolResult { tool_call_id, result, is_error } => {
                    Event::ToolResult { tool_call_id, result, is_error: Some(is_error) }
                }
                Translated::Context { tokens, window_tokens } => Event::ContextSize {
                    tokens: whole(&tokens),
                    model: Some(self.config.name.clone()),
                    window_tokens: window_tokens.as_ref().map(whole),
                },
                Translated::Plan { steps } => Event::Plan { steps },
            };
            if let Some(sink) = &sink {
                sink.emit(event);
            }
        }
    }
}

fn message(error: RpcError) -> String {
    error.message().to_owned()
}

/// `Event` counts whole tokens; an agent that sends a fraction loses it here.
fn whole(number: &serde_json::Number) -> u64 {
    number.as_u64().unwrap_or_else(|| number.as_f64().unwrap_or(0.0) as u64)
}

fn prompt_params(session_id: &str, text: &str) -> Value {
    json!({ "sessionId": session_id, "prompt": [{ "type": "text", "text": text }] })
}
