//! ACP agents (`server/providers/acp.ts`): one provider for every agent that
//! speaks the Agent Client Protocol on stdio. One process, N sessions.
//! Permissions are granted: nobody watches a headless agent's prompt.

pub mod agents;
mod config_options;
pub mod jsonrpc;
pub mod session_store;
pub mod translate;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, watch, Notify};
use topics_server_providers::api::{StopCause, TurnEnd, TurnEndInfo};
use topics_server_providers::core::stop_reason::{classify_turn_error, is_acp_stop_reason};

use crate::host::{self, Deps};
use crate::provider::{Event, EventSink, Provider, SendOptions, SendReceipt};
use crate::util::{lock, topic_workspace};
use config_options::{current_model, model_options, set_option, Applied};
use jsonrpc::{Incoming, Peer};

pub const PROTOCOL_VERSION: u64 = 1;
pub const VERSION_UNSUPPORTED: &str = "ACP_VERSION_UNSUPPORTED";
const PROMPT_TIMEOUT_MARK: &str = "ACP_PROMPT_TIMEOUT";

/// The variables an agent's process inherits, and nothing else.
const ENV_ALLOWLIST: &[&str] = &[
    "PATH", "HOME", "TERM", "LANG", "LC_ALL", "LC_CTYPE", "NODE_ENV", "TZ", "USER", "SHELL", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy", "GEMINI_API_KEY", "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT",
];

#[derive(Debug, Clone, Default)]
pub struct Config {
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub default_workspace: Option<String>,
}

impl Config {
    /// The `AcpProviderConfig` object Bun passes around.
    pub fn from_json(config: &Value) -> Result<Self, String> {
        let text = |key: &str| config[key].as_str().filter(|s| !s.is_empty()).map(str::to_string);
        Ok(Self {
            name: text("name").ok_or("acp: the config has no name")?,
            command: text("command").ok_or("acp: the config has no command")?,
            args: config["args"].as_array().into_iter().flatten().filter_map(|a| a.as_str().map(str::to_string)).collect(),
            env: config["env"].as_object().into_iter().flatten().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect(),
            default_workspace: text("defaultWorkspace"),
        })
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Timings {
    /// Hard cap of a turn.
    pub prompt: Duration,
    /// How long a new prompt waits for the previous one to answer its cancel.
    pub previous_settle: Duration,
    pub set_option: Duration,
    pub kill_grace: Duration,
}

impl Default for Timings {
    fn default() -> Self {
        Self {
            prompt: Duration::from_secs(30 * 60),
            previous_settle: Duration::from_secs(60),
            set_option: Duration::from_secs(10),
            kill_grace: Duration::from_secs(3),
        }
    }
}

#[derive(Default)]
struct Turn {
    handler: Option<Arc<dyn EventSink>>,
    translate: translate::State,
    full_text: String,
    /// Why we asked to cancel.
    aborting: Option<String>,
    prompt_in_flight: bool,
    /// The prompt the agent has not answered yet; true once it has.
    prompt: Option<watch::Receiver<bool>>,
    model: Option<String>,
    effort: Option<String>,
}

struct Session {
    id: String,
    cwd: String,
    turn: Mutex<Turn>,
}

struct Ticket {
    cancelled: AtomicBool,
    wake: Notify,
}

#[derive(Clone)]
struct Connection {
    peer: Arc<Peer>,
    /// Tells the task that owns the child to end it.
    kill: mpsc::UnboundedSender<()>,
    alive: watch::Receiver<bool>,
    agent_capabilities: Value,
}

#[derive(Default)]
struct State {
    connection: Option<Connection>,
    stopped: bool,
    binary_missing_logged: bool,
    no_model: bool,
    no_effort: bool,
    known_models: Vec<String>,
    active_model: Option<String>,
    /// `(agent version, reason)`: permanent until `start`.
    version_mismatch: Option<(u64, String)>,
    sessions: HashMap<String, Arc<Session>>,
    by_session_id: HashMap<String, String>,
    /// Command lists heard for a session id not registered yet: the reading task
    /// can run ahead of the one waiting for `session/new`.
    early_commands: HashMap<String, Value>,
    waiting: HashMap<String, Arc<Ticket>>,
}

struct Shared {
    config: Config,
    deps: Deps,
    state: Mutex<State>,
}

pub struct AcpProvider {
    shared: Arc<Shared>,
    connecting: tokio::sync::Mutex<()>,
    capabilities: Vec<&'static str>,
    timings: Timings,
}

/// The callbacks of one process's peer.
struct FromAgent(Arc<Shared>);

impl Incoming for FromAgent {
    fn notification(&self, method: &str, params: Value) {
        if method == "session/update" {
            self.0.session_update(&params);
        }
    }

    fn request(&self, method: &str, params: Value) -> Option<Value> {
        (method == "session/request_permission").then(|| permission(&params))
    }
}

/// The permission policy: the most permissive option offered.
fn permission(params: &Value) -> Value {
    let options = params["options"].as_array().cloned().unwrap_or_default();
    let of_kind = |kind: &str| options.iter().find(|o| o["kind"] == kind);
    let pick = of_kind("allow_always").or_else(|| of_kind("allow_once")).or_else(|| options.first());
    match pick.and_then(|p| p["optionId"].as_str()).filter(|id| !id.is_empty()) {
        Some(id) => json!({"outcome": {"outcome": "selected", "optionId": id}}),
        None => json!({"outcome": {"outcome": "cancelled"}}),
    }
}

impl Shared {
    fn session_update(&self, params: &Value) {
        let (session_key, session) = {
            let mut state = lock(&self.state);
            let id = params["sessionId"].as_str().unwrap_or("");
            let Some(key) = state.by_session_id.get(id) else {
                if params["update"]["sessionUpdate"] == "available_commands_update" && state.early_commands.len() < 16 {
                    state.early_commands.insert(id.to_string(), params["update"].clone());
                }
                return;
            };
            let Some(session) = state.sessions.get(key) else { return };
            (key.clone(), session.clone())
        };
        let update = &params["update"];
        let mut events = Vec::new();
        let handler = {
            let mut turn = lock(&session.turn);
            // The command list is announced before any turn has a handler: kept anyway.
            let commands = update["sessionUpdate"] == "available_commands_update";
            if !commands && turn.handler.is_none() {
                return;
            }
            for translated in translate::translate(update, &mut turn.translate, &self.config.name) {
                match translated {
                    translate::Translated::Commands(list) => self.deps.commands.record(&session_key, list, &self.config.name, Some(&session.cwd)),
                    translate::Translated::Event(Event::TextDelta { text, .. }) => {
                        turn.full_text.push_str(&text);
                        events.push(Event::TextDelta { text, full_text: turn.full_text.clone() });
                    }
                    translate::Translated::Event(event) => events.push(event),
                }
            }
            turn.handler.clone()
        };
        if let Some(handler) = handler {
            events.into_iter().for_each(|e| handler.emit(e));
        }
    }

    /// The agent's sessions die with its process. The ids on disk stay, for `session/load`.
    fn drop_sessions(state: &mut State) {
        for session in state.sessions.values() {
            lock(&session.turn).prompt_in_flight = false;
        }
        state.sessions.clear();
        state.by_session_id.clear();
        state.early_commands.clear();
    }

    fn absorb(&self, res: &Value) {
        let mut state = lock(&self.state);
        if let Some(names) = model_options(res) {
            state.known_models = names;
        }
        if let Some(current) = current_model(res) {
            state.active_model = Some(current);
        }
    }

    fn register(&self, session_key: &str, id: &str, cwd: &str) -> Arc<Session> {
        let session = Arc::new(Session { id: id.into(), cwd: cwd.into(), turn: Mutex::default() });
        let mut state = lock(&self.state);
        state.sessions.insert(session_key.into(), session.clone());
        state.by_session_id.insert(id.into(), session_key.into());
        let early = state.early_commands.remove(id);
        drop(state);
        if let Some(update) = early {
            self.session_update(&json!({"sessionId": id, "update": update}));
        }
        session
    }

    /// Ends the process, if any. The receiver turns false once it has exited.
    fn teardown(&self, reason: &str) -> Option<watch::Receiver<bool>> {
        let connection = {
            let mut state = lock(&self.state);
            let connection = state.connection.take();
            Shared::drop_sessions(&mut state);
            connection
        }?;
        connection.peer.close(reason);
        let _ = connection.kill.send(());
        Some(connection.alive)
    }
}

impl AcpProvider {
    pub fn new(config: Config, deps: Deps) -> Self {
        Self::with_timings(config, deps, Timings::default())
    }

    pub fn with_timings(config: Config, deps: Deps, timings: Timings) -> Self {
        let mut capabilities = vec!["streaming", "tools", "thinking", "sessions", "abort"];
        if config.name == "jcode" {
            capabilities.push("coding-tasks");
        }
        Self {
            shared: Arc::new(Shared { config, deps, state: Mutex::default() }),
            connecting: tokio::sync::Mutex::new(()),
            capabilities,
            timings,
        }
    }

    fn name_(&self) -> &str {
        &self.shared.config.name
    }

    /// A command with a slash must be a file; a bare one is looked up on PATH.
    fn resolve_binary(&self) -> Option<PathBuf> {
        let command = &self.shared.config.command;
        if command.contains('/') {
            return Path::new(command).exists().then(|| PathBuf::from(command));
        }
        let path = self.shared.deps.env.get("PATH")?;
        std::env::split_paths(path).map(|dir| dir.join(command)).find(|p| is_executable(p))
    }

    fn home(&self) -> String {
        self.shared.deps.env_set("HOME").unwrap_or("/tmp").to_string()
    }

    fn fallback_cwd(&self) -> String {
        self.shared.config.default_workspace.clone().filter(|w| !w.is_empty()).unwrap_or_else(|| self.home())
    }

    fn live(&self) -> Option<Connection> {
        lock(&self.shared.state).connection.clone().filter(|c| !c.peer.is_closed())
    }

    /// Spawns and negotiates once: two chats starting together find the same process.
    async fn connection(&self) -> Result<Connection, String> {
        let _one = self.connecting.lock().await;
        if let Some((_, reason)) = &lock(&self.shared.state).version_mismatch {
            return Err(reason.clone());
        }
        if let Some(connection) = self.live() {
            return Ok(connection);
        }
        self.connect().await
    }

    async fn connect(&self) -> Result<Connection, String> {
        let config = &self.shared.config;
        let binary = self.resolve_binary().ok_or_else(|| format!("ACP_BINARY_NOT_FOUND: {}", config.command))?;
        let mut command = Command::new(binary);
        command.args(&config.args).env_clear();
        for key in ENV_ALLOWLIST {
            if let Some(value) = self.shared.deps.env_set(key) {
                command.env(key, value);
            }
        }
        command.envs(config.env.iter().map(|(k, v)| (k, v)));
        command.current_dir(self.fallback_cwd()).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        let mut child = command.spawn().map_err(|e| format!("PROCESS_DIED_{e}"))?;
        let (peer, mut lines) = Peer::new();
        let peer = Arc::new(peer);
        if let Some(mut stdin) = child.stdin.take() {
            tokio::spawn(async move {
                while let Some(mut line) = lines.recv().await {
                    line.push('\n');
                    if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                        break;
                    }
                }
            });
        }
        let name = config.name.clone();
        if let Some(stderr) = child.stderr.take() {
            let name = name.clone();
            tokio::spawn(async move {
                each_line(stderr, |line| {
                    if !line.trim().is_empty() {
                        eprintln!("[ACP:{name}] stderr: {}", head(line.trim(), 500));
                    }
                })
                .await
            });
        }
        let reader = child.stdout.take().map(|stdout| {
            let (peer, incoming) = (peer.clone(), FromAgent(self.shared.clone()));
            tokio::spawn(async move {
                each_line(stdout, |line| {
                    if let Some(problem) = peer.handle_line(line, &incoming) {
                        eprintln!("[ACP:{name}] {problem} — {}", head(line, 200));
                    }
                })
                .await
            })
        });
        let (kill, killed) = mpsc::unbounded_channel();
        let (gone, alive) = watch::channel(true);
        let shared = self.shared.clone();
        let watched = peer.clone();
        let grace = self.timings.kill_grace;
        tokio::spawn(async move {
            let detail = wait_child(child, killed, grace).await;
            // What the agent wrote before dying is still read first.
            if let Some(reader) = reader {
                let _ = tokio::time::timeout(Duration::from_secs(1), reader).await;
            }
            {
                let mut state = lock(&shared.state);
                if state.connection.as_ref().is_some_and(|c| Arc::ptr_eq(&c.peer, &watched)) {
                    state.connection = None;
                    Shared::drop_sessions(&mut state);
                }
            }
            watched.close(&detail);
            let _ = gone.send(false);
        });
        let mut connection = Connection { peer: peer.clone(), kill, alive, agent_capabilities: json!({}) };
        lock(&self.shared.state).connection = Some(connection.clone());
        let capabilities = json!({"fs": {"readTextFile": false, "writeTextFile": false}, "terminal": false});
        // Both the v1 keys and the v2 draft ones: two ignored fields cost nothing.
        let result = peer
            .request(
                "initialize",
                json!({"protocolVersion": PROTOCOL_VERSION, "clientCapabilities": capabilities, "capabilities": capabilities,
                       "info": {"name": "topics", "title": "Topics", "version": "1"}}),
            )
            .await
            .map_err(|e| e.message)?;
        // The version the agent chose: higher than ours means it could not come down to us.
        if let Some(version) = result["protocolVersion"].as_u64().filter(|v| *v > PROTOCOL_VERSION) {
            let reason = format!("{VERSION_UNSUPPORTED}_{version}");
            lock(&self.shared.state).version_mismatch = Some((version, reason.clone()));
            eprintln!("[ACP:{}] the agent speaks ACP v{version}, we v{PROTOCOL_VERSION}: closing", config.name);
            self.shared.teardown(&reason);
            return Err(reason);
        }
        connection.agent_capabilities = ["agentCapabilities", "capabilities"].iter().map(|k| &result[*k]).find(|v| !v.is_null()).cloned().unwrap_or_else(|| json!({}));
        if let Some(current) = lock(&self.shared.state).connection.as_mut().filter(|c| Arc::ptr_eq(&c.peer, &peer)) {
            current.agent_capabilities = connection.agent_capabilities.clone();
        }
        Ok(connection)
    }

    /// The chat's live session, the one remembered on disk (if the agent can reload), or a new one.
    async fn session(&self, connection: &Connection, session_key: &str) -> Result<Arc<Session>, String> {
        if let Some(session) = lock(&self.shared.state).sessions.get(session_key) {
            return Ok(session.clone());
        }
        let deps = &self.shared.deps;
        let cwd = match topic_workspace(&deps.db, deps.env_set("HOME").map(str::to_string), session_key).await {
            Some(path) => path,
            None => self.fallback_cwd(),
        };
        let name = self.name_();
        let mut remembered = None;
        if let Some((id, was)) = session_store::read(&deps.db, name, session_key).await {
            if was.filter(|w| !w.is_empty()).is_some_and(|w| w != cwd) {
                session_store::forget(&deps.db, name, session_key).await;
            } else {
                remembered = Some(id);
            }
        }
        let capabilities = &connection.agent_capabilities;
        let can_load = capabilities["loadSession"] == true || capabilities["session"].get("load").is_some();
        if let Some(id) = remembered.filter(|_| can_load) {
            match connection.peer.request("session/load", json!({"sessionId": id, "cwd": cwd, "mcpServers": []})).await {
                Ok(_) => return Ok(self.shared.register(session_key, &id, &cwd)),
                Err(error) => {
                    eprintln!("[ACP:{name}] session/load failed, opening a new one: {}", error.message);
                    session_store::forget(&deps.db, name, session_key).await;
                }
            }
        }
        let res = connection.peer.request("session/new", json!({"cwd": cwd, "mcpServers": []})).await.map_err(|e| e.message)?;
        let id = res["sessionId"].as_str().filter(|id| !id.is_empty()).ok_or("ACP_NO_SESSION_ID")?;
        self.shared.absorb(&res);
        let session = self.shared.register(session_key, id, &cwd);
        if let Err(error) = session_store::write(&deps.db, name, session_key, id, &cwd).await {
            eprintln!("[ACP:{name}] could not remember the session: {error}");
        }
        Ok(session)
    }

    async fn apply_model(&self, connection: &Connection, session: &Session, model: Option<&str>) {
        let name = self.name_();
        let Some(model) = model.filter(|m| !m.is_empty()) else { return };
        if lock(&session.turn).model.as_deref() == Some(model) {
            return;
        }
        {
            let state = lock(&self.shared.state);
            if state.no_model {
                return;
            }
            // `session/set_model` accepts an invented name and fails later, mid turn.
            if !state.known_models.is_empty() && !state.known_models.iter().any(|m| m == model) {
                eprintln!("[ACP:{name}] model \"{model}\" is not among the {} declared: the turn runs on the default model", state.known_models.len());
                return;
            }
        }
        match set_option(&connection.peer, "session/set_model", &session.id, "model", model, self.timings.set_option, "ACP_SET_MODEL_TIMEOUT").await {
            Applied::Yes(res) => {
                self.shared.absorb(&res);
                lock(&session.turn).model = Some(current_model(&res).unwrap_or_else(|| model.to_string()));
            }
            Applied::Unsupported => {
                lock(&self.shared.state).no_model = true;
                eprintln!("[ACP:{name}] cannot change model (no session/set_model): turns run on the agent's choice");
            }
            Applied::Refused(why) => eprintln!("[ACP:{name}] model \"{model}\" not applied: {why}"),
        }
    }

    async fn apply_effort(&self, connection: &Connection, session: &Session, session_key: &str) {
        let name = self.name_();
        if lock(&self.shared.state).no_effort {
            return;
        }
        let Some(effort) = session_store::topic_effort(&self.shared.deps.db, session_key).await else { return };
        if lock(&session.turn).effort.as_ref() == Some(&effort) {
            return;
        }
        match set_option(&connection.peer, "session/set_reasoning_effort", &session.id, "effort", &effort, self.timings.set_option, "ACP_SET_EFFORT_TIMEOUT").await {
            Applied::Yes(_) => lock(&session.turn).effort = Some(effort),
            Applied::Unsupported => {
                lock(&self.shared.state).no_effort = true;
                eprintln!("[ACP:{name}] cannot change effort (no session/set_reasoning_effort)");
            }
            Applied::Refused(why) => {
                // Normal for models without thinking: marked so it is not asked again.
                eprintln!("[ACP:{name}] effort \"{effort}\" not applied: {why}");
                lock(&session.turn).effort = Some(effort);
            }
        }
    }

    fn cancel(&self, session_id: &str) {
        if let Some(connection) = self.live() {
            connection.peer.notify("session/cancel", json!({"sessionId": session_id}));
        }
    }

    /// Asks to cancel the prompt still running and waits for its answer, up to a bound.
    async fn previous_settled(&self, session: &Session, ticket: &Ticket) {
        let (previous, cancel) = {
            let mut turn = lock(&session.turn);
            let Some(previous) = turn.prompt.clone() else { return };
            let cancel = turn.aborting.is_none();
            if cancel {
                turn.aborting = Some("superseded".into());
            }
            (previous, cancel)
        };
        if cancel {
            self.cancel(&session.id);
        }
        let mut previous = previous;
        tokio::select! {
            _ = previous.wait_for(|done| *done) => {}
            _ = ticket.wake.notified() => {}
            _ = tokio::time::sleep(self.timings.previous_settle) => {}
        }
    }

    fn drop_waiting(&self, session_key: &str) {
        if let Some(ticket) = lock(&self.shared.state).waiting.get(session_key) {
            ticket.cancelled.store(true, Ordering::SeqCst);
            ticket.wake.notify_one();
        }
    }

    /// Sends the prompt and waits for the agent's `stopReason`, under the cap.
    async fn prompt(&self, connection: &Connection, session: &Arc<Session>, message: &str) -> Result<Value, String> {
        let request = connection.peer.request("session/prompt", json!({"sessionId": session.id, "prompt": [{"type": "text", "text": message}]}));
        let (done, settled) = watch::channel(false);
        lock(&session.turn).prompt = Some(settled.clone());
        let (answer, answered) = tokio::sync::oneshot::channel();
        let owner = session.clone();
        // Its own task: a timeout ends the wait, not the prompt.
        tokio::spawn(async move {
            let result = request.await;
            {
                let mut turn = lock(&owner.turn);
                if turn.prompt.as_ref().is_some_and(|p| p.same_channel(&settled)) {
                    turn.prompt = None;
                }
            }
            let _ = done.send(true);
            let _ = answer.send(result);
        });
        match tokio::time::timeout(self.timings.prompt, answered).await {
            Ok(Ok(result)) => result.map_err(|e| e.message),
            Ok(Err(_)) => Err("ACP_CONNECTION_CLOSED".into()),
            Err(_) => Err(PROMPT_TIMEOUT_MARK.into()),
        }
    }

    async fn turn(&self, session_key: &str, message: &str, sink: &Arc<dyn EventSink>, model: Option<&str>, session: &mut Option<Arc<Session>>) -> Result<(), String> {
        let connection = self.connection().await?;
        let current = self.session(&connection, session_key).await?;
        *session = Some(current.clone());
        // Before the prompt: after it they would apply to the next turn.
        self.apply_model(&connection, &current, model).await;
        self.apply_effort(&connection, &current, session_key).await;
        {
            let mut turn = lock(&current.turn);
            turn.handler = Some(sink.clone());
            turn.full_text.clear();
            turn.aborting = None;
            turn.prompt_in_flight = true;
        }
        let answer = self.prompt(&connection, &current, message).await?;
        let (full_text, aborting) = {
            let mut turn = lock(&current.turn);
            turn.prompt_in_flight = false;
            (turn.full_text.clone(), turn.aborting.clone())
        };
        let raw = &answer["stopReason"];
        let end = if is_acp_stop_reason(raw) { serde_json::from_value(raw.clone()).unwrap_or(TurnEnd::EndTurn) } else { TurnEnd::EndTurn };
        let cause = if end == TurnEnd::Cancelled { aborting.and_then(|r| cause_of(&r)) } else { None };
        let message = done_message(full_text, TurnEndInfo { end, cause, detail: None, turn_id: None });
        sink.emit(if end == TurnEnd::Cancelled { Event::Aborted { message } } else { Event::Done { message } });
        Ok(())
    }

    fn turn_failed(&self, error: String, session: Option<&Arc<Session>>, sink: &Arc<dyn EventSink>) {
        let (aborting, full_text, pending) = match session {
            Some(s) => {
                let mut turn = lock(&s.turn);
                turn.prompt_in_flight = false;
                (turn.aborting.clone(), turn.full_text.clone(), turn.prompt.is_some())
            }
            None => (None, String::new(), false),
        };
        let fallback = aborting.as_deref().and_then(cause_of).unwrap_or(StopCause::ProviderError);
        let info = classify_turn_error(&error, Some(fallback));
        // The cap closes the turn, not the prompt: cancel it and detach the handler.
        if let Some(s) = session.filter(|_| pending && error == PROMPT_TIMEOUT_MARK) {
            let cancel = {
                let mut turn = lock(&s.turn);
                let cancel = turn.aborting.is_none();
                if cancel {
                    turn.aborting = Some("wall-clock".into());
                }
                if turn.handler.as_ref().is_some_and(|h| Arc::ptr_eq(h, sink)) {
                    turn.handler = None;
                }
                cancel
            };
            if cancel {
                self.cancel(&s.id);
            }
        }
        if info.end == TurnEnd::Cancelled {
            sink.emit(Event::Aborted { message: done_message(full_text, info) });
        } else {
            let detail = info.detail.filter(|d| !d.is_empty()).unwrap_or(error);
            sink.emit(Event::Error { error: detail });
        }
    }
}

fn cause_of(reason: &str) -> Option<StopCause> {
    serde_json::from_value(Value::from(reason)).ok()
}

fn done_message(result: String, turn_end: TurnEndInfo) -> Option<Value> {
    Some(json!({"result": result, "turnEnd": turn_end}))
}

#[async_trait]
impl Provider for AcpProvider {
    fn name(&self) -> &str {
        self.name_()
    }

    fn capabilities(&self) -> &[&'static str] {
        &self.capabilities
    }

    /// The history is the agent's: system blocks go inline in the turn.
    fn context_strategy(&self) -> Option<&'static str> {
        Some("inline-system")
    }

    /// "Can we serve a chat", not "is a process alive": it is spawned at the first turn.
    fn connected(&self) -> bool {
        {
            let state = lock(&self.shared.state);
            if state.stopped || state.version_mismatch.is_some() {
                return false;
            }
            if let Some(connection) = &state.connection {
                return *connection.alive.borrow();
            }
        }
        self.resolve_binary().is_some()
    }

    fn start(&self) {
        let missing = self.resolve_binary().is_none();
        let mut state = lock(&self.shared.state);
        state.stopped = false;
        state.version_mismatch = None;
        if missing && !state.binary_missing_logged {
            state.binary_missing_logged = true;
            eprintln!("[ACP:{}] executable \"{}\" not found on PATH", self.name_(), self.shared.config.command);
        }
    }

    async fn stop(&self) {
        lock(&self.shared.state).stopped = true;
        if let Some(mut alive) = self.shared.teardown("ACP_PROVIDER_STOPPED") {
            let _ = tokio::time::timeout(self.timings.kill_grace + Duration::from_millis(500), alive.wait_for(|a| !*a)).await;
        }
    }

    async fn send_chat(&self, session_key: &str, message: &str, sink: Arc<dyn EventSink>, options: SendOptions) -> Result<SendReceipt, String> {
        // One prompt per session at a time. Checked before any await, so a Stop finds the ticket.
        let prior = {
            let mut state = lock(&self.shared.state);
            let prior = state.sessions.get(session_key).filter(|s| lock(&s.turn).prompt.is_some()).cloned();
            prior.map(|prior| {
                let ticket = Arc::new(Ticket { cancelled: AtomicBool::new(false), wake: Notify::new() });
                state.waiting.insert(session_key.into(), ticket.clone());
                (prior, ticket)
            })
        };
        if let Some((prior, ticket)) = prior {
            self.previous_settled(&prior, &ticket).await;
            {
                let mut state = lock(&self.shared.state);
                if state.waiting.get(session_key).is_some_and(|t| Arc::ptr_eq(t, &ticket)) {
                    state.waiting.remove(session_key);
                }
            }
            if ticket.cancelled.load(Ordering::SeqCst) {
                return Ok(SendReceipt { run_id: None, not_sent: Some(true) });
            }
        }
        let mut session = None;
        if let Err(error) = self.turn(session_key, message, &sink, options.model.as_deref(), &mut session).await {
            self.turn_failed(error, session.as_ref(), &sink);
        }
        Ok(SendReceipt::default())
    }

    async fn abort(&self, session_key: &str, reason: &str) {
        self.drop_waiting(session_key);
        let Some(session) = lock(&self.shared.state).sessions.get(session_key).cloned() else { return };
        lock(&session.turn).aborting = Some(reason.into());
        // A notification: the confirmation is the prompt's `stopReason: "cancelled"`.
        self.cancel(&session.id);
    }

    async fn reset_session(&self, session_key: &str) {
        self.drop_waiting(session_key);
        let session = lock(&self.shared.state).sessions.get(session_key).cloned();
        if let Some(session) = session {
            let cancel = {
                let mut turn = lock(&session.turn);
                if turn.prompt.is_some() && turn.aborting.is_none() {
                    turn.aborting = Some("user".into());
                }
                turn.prompt.is_some()
            };
            if cancel {
                self.cancel(&session.id);
            }
            let mut state = lock(&self.shared.state);
            state.sessions.remove(session_key);
            state.by_session_id.remove(&session.id);
        }
        session_store::forget(&self.shared.deps.db, self.name_(), session_key).await;
    }

    fn owns_session(&self, session_key: &str) -> Option<bool> {
        Some(lock(&self.shared.state).sessions.contains_key(session_key))
    }

    fn has_pending_send(&self, session_key: &str) -> bool {
        lock(&self.shared.state).sessions.get(session_key).is_some_and(|s| lock(&s.turn).prompt_in_flight)
    }

    /// All sessions live in the one child: its health is theirs.
    fn is_turn_process_alive(&self, _session_key: &str) -> Option<bool> {
        Some(lock(&self.shared.state).connection.as_ref().is_some_and(|c| *c.alive.borrow()))
    }

    /// A throwaway session: service calls must not enter the chat's context.
    async fn complete(&self, messages: Vec<(String, String)>, model: Option<String>) -> Result<String, String> {
        let connection = self.connection().await?;
        let cwd = self.fallback_cwd();
        let res = connection.peer.request("session/new", json!({"cwd": cwd, "mcpServers": []})).await.map_err(|e| e.message)?;
        let id = res["sessionId"].as_str().filter(|id| !id.is_empty()).ok_or("ACP_NO_SESSION_ID")?.to_string();
        self.shared.absorb(&res);
        let key = format!("__complete__:{id}");
        let session = self.shared.register(&key, &id, &cwd);
        self.apply_model(&connection, &session, model.as_deref()).await;
        lock(&session.turn).handler = Some(Arc::new(|_: Event| {}));
        let flat = messages
            .iter()
            .map(|(role, content)| if role == "user" { content.clone() } else { format!("[{role}] {content}") })
            .collect::<Vec<_>>()
            .join("\n\n");
        let answer = self.prompt(&connection, &session, &flat).await;
        if answer.as_ref().is_err_and(|e| e == PROMPT_TIMEOUT_MARK) {
            connection.peer.notify("session/cancel", json!({"sessionId": id}));
        }
        {
            let mut state = lock(&self.shared.state);
            state.sessions.remove(&key);
            state.by_session_id.remove(&id);
        }
        answer?;
        let text = lock(&session.turn).full_text.clone();
        Ok(text)
    }

    fn list_models(&self) -> Option<Vec<String>> {
        Some(lock(&self.shared.state).known_models.clone())
    }

    fn default_model(&self) -> Option<String> {
        lock(&self.shared.state).active_model.clone()
    }

    /// `acp/diagnostic.ts`: why the row is off.
    async fn diagnose(&self) -> Value {
        let config = &self.shared.config;
        let name = &config.name;
        let binary = self.resolve_binary().map(|p| p.to_string_lossy().into_owned());
        let version = match &binary {
            Some(bin) => probe_version(self.shared.deps.host.as_ref(), bin).await,
            None => None,
        };
        let (connected, mismatch) = {
            let state = lock(&self.shared.state);
            (state.connection.as_ref().is_some_and(|c| !c.peer.is_closed()), state.version_mismatch.clone())
        };
        let requirement = |key: &str, label: String, present: bool, hint: Option<String>| {
            let mut r = json!({"key": format!("{name}-{key}"), "label": label, "present": present});
            if let Some(hint) = hint {
                r["hint"] = hint.into();
            }
            r
        };
        let mut out = json!({
            "name": name,
            "status": if mismatch.is_none() && binary.is_some() { "ready" } else { "unavailable" },
            "requirements": [
                requirement("binary", format!("Eseguibile \"{}\" disponibile", config.command), binary.is_some(),
                    binary.is_none().then(|| format!("Installa \"{}\" o dichiaralo in ACP_AGENTS", config.command))),
                requirement("handshake", "Handshake ACP completato".into(), connected, (!connected).then(|| "Si negozia al primo messaggio".into())),
                requirement("protocol", format!("Protocollo ACP v{PROTOCOL_VERSION}"), mismatch.is_none(), mismatch.as_ref().map(|(v, _)|
                    format!("L'agente parla ACP v{v}: aggiorna Topics o installa una versione dell'agente che parli v{PROTOCOL_VERSION}"))),
            ],
        });
        if let Some(binary) = binary {
            out["binaryPath"] = binary.into();
        }
        if let Some(version) = version {
            out["version"] = version.into();
        }
        if let Some((_, reason)) = mismatch {
            out["lastError"] = reason.into();
        }
        out
    }
}

/// `<bin> --version`, two seconds at most: the first `X.Y[.Z][-tag]` of the first line, else the line.
async fn probe_version(host: &dyn host::Host, binary: &str) -> Option<String> {
    let out = host.run(host::Command { argv: vec![binary.into(), "--version".into()], timeout: Duration::from_secs(2), ..Default::default() }).await;
    if out.timed_out {
        return None;
    }
    let said = if out.stdout.is_empty() { &out.stderr } else { &out.stdout };
    let clean = regex::Regex::new(r"\x1b\[[0-9;]*m").ok()?.replace_all(said.trim(), "").into_owned();
    let first = clean.trim().lines().next()?.trim().to_string();
    let semver = regex::Regex::new(r"v?[0-9]+\.[0-9]+(\.[0-9]+)?(-[A-Za-z0-9_.]+)?").ok()?;
    Some(semver.find(&first).map(|m| m.as_str().to_string()).unwrap_or(first)).filter(|v| !v.is_empty())
}

fn is_executable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else { return false };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

fn head(text: &str, chars: usize) -> String {
    text.chars().take(chars).collect()
}

/// Lines of any bytes: invalid UTF-8 is replaced, never fatal.
async fn each_line(source: impl tokio::io::AsyncRead + Unpin, mut line: impl FnMut(&str)) {
    let mut reader = BufReader::new(source);
    let mut buffer = Vec::new();
    loop {
        buffer.clear();
        match reader.read_until(b'\n', &mut buffer).await {
            Ok(0) | Err(_) => return,
            Ok(_) => line(String::from_utf8_lossy(&buffer).trim_end_matches(['\n', '\r'])),
        }
    }
}

/// Waits for the exit, or ends the child when asked (or when the provider is
/// dropped): SIGTERM, then SIGKILL after the grace. Returns `PROCESS_DIED_<code or signal>`.
async fn wait_child(mut child: Child, mut kill: mpsc::UnboundedReceiver<()>, grace: Duration) -> String {
    let status = tokio::select! {
        status = child.wait() => status,
        _ = kill.recv() => {
            terminate(&mut child);
            match tokio::time::timeout(grace, child.wait()).await {
                Ok(status) => status,
                Err(_) => {
                    let _ = child.start_kill();
                    child.wait().await
                }
            }
        }
    };
    match status {
        Ok(status) => match status.code() {
            Some(code) => format!("PROCESS_DIED_{code}"),
            None => format!("PROCESS_DIED_{}", signal_name(&status)),
        },
        Err(error) => format!("PROCESS_DIED_{error}"),
    }
}

fn terminate(child: &mut Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id().and_then(|p| i32::try_from(p).ok()) {
        // SAFETY: the pid is of a child not yet waited for, so it cannot have been reused.
        unsafe { libc::kill(pid, libc::SIGTERM) };
        return;
    }
    let _ = child.start_kill();
}

fn signal_name(status: &std::process::ExitStatus) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        match status.signal() {
            Some(libc::SIGTERM) => return "SIGTERM".into(),
            Some(libc::SIGKILL) => return "SIGKILL".into(),
            Some(libc::SIGINT) => return "SIGINT".into(),
            Some(libc::SIGSEGV) => return "SIGSEGV".into(),
            Some(libc::SIGABRT) => return "SIGABRT".into(),
            Some(other) => return other.to_string(),
            None => {}
        }
    }
    let _ = status;
    "unknown".into()
}
