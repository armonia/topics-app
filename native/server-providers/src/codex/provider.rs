//! `providers/codex.ts`: one `codex exec` child per turn. This crate is the
//! one writer of `codex_sessions`.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{Map, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, watch, Notify};
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{js, Db};

use super::args::{self, ExecOptions};
use super::events::{parse_oneshot, route_event, RouteContext, TurnState};
use super::fork::{self, PendingFork};
use super::ports::CodexHost;
use super::util::trim;
use super::{bin, models, session};
use crate::api::*;
use crate::core::procs::random_uuid;

/// The table this provider alone writes.
pub const OWNED_TABLES: &[&str] = &["codex_sessions"];
pub const KILL_GRACE: Duration = Duration::from_secs(3);
/// `PROVIDER_TURN_TIMEOUT_MS`, the cap of a one-shot.
const TURN_TIMEOUT_MS: u64 = 30 * 60 * 1000;

const ENV_ALLOWLIST: [&str; 28] = [
    "PATH", "HOME", "TERM", "LANG", "LC_ALL", "LC_CTYPE",
    "NODE_ENV", "TZ", "USER", "SHELL", "TMPDIR",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
    "OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_HOME", "CODEX_SESSION_DIR",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
    "http_proxy", "https_proxy", "no_proxy", "all_proxy",
    // Windows cannot start a process without these; Bun adds them by itself.
    "SystemRoot", "PATHEXT",
];

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

#[derive(Debug, Clone, Default)]
pub struct CodexConfig {
    pub model: Option<String>,
    /// `auto` or `full-access`.
    pub approval_mode: Option<String>,
    pub default_workspace: Option<String>,
}

/// The dispatch bridge is narrower than the interactive one.
pub fn topics_mcp_profile(global_orchestrator: bool, mcp_policy: Option<&str>) -> Option<&'static str> {
    if global_orchestrator {
        Some("global-orchestrator")
    } else {
        (mcp_policy == Some("bridge-only")).then_some("codex-dispatch")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Invocation {
    Resume(String),
    Fork(String),
    Fresh,
}

/// A stale thread falls back cleanly; a fork only while its parent has not moved.
pub fn resolve_invocation(stored: Option<&str>, rollout_exists: bool, fork: Option<&PendingFork>) -> Invocation {
    match (stored.filter(|s| !s.is_empty()), fork) {
        (Some(id), _) if rollout_exists => Invocation::Resume(id.to_string()),
        (_, Some(f)) if f.parent_rollout_exists && f.parent_unchanged => Invocation::Fork(f.parent_thread_id.clone()),
        _ => Invocation::Fresh,
    }
}

#[derive(Debug, Clone, Copy)]
enum Signal {
    Interrupt,
    Terminate,
    Kill,
}

/// A live child: it is owned by the task that reads it.
struct Running {
    signals: mpsc::UnboundedSender<Signal>,
    exited: watch::Sender<bool>,
    /// Its close has been handled.
    closed: watch::Sender<bool>,
}

impl Running {
    fn signal(&self, signal: Signal) {
        let _ = self.signals.send(signal);
    }
}

#[derive(Default)]
struct Ticket {
    cancelled: AtomicBool,
    wake: Notify,
}

#[derive(Default)]
struct Sessions {
    children: HashMap<String, Arc<Running>>,
    /// Sends waiting for the session's previous child, so a Stop reaches them.
    waiting: HashMap<String, Arc<Ticket>>,
    states: HashMap<String, Arc<Mutex<TurnState>>>,
}

struct Inner {
    config: CodexConfig,
    host: Arc<dyn CodexHost>,
    db: Db,
    data_dir: PathBuf,
    started: AtomicBool,
    sessions: Mutex<Sessions>,
    /// Makes "no child yet, spawn one" one step, against a second send and a Stop.
    spawning: tokio::sync::Mutex<()>,
}

pub struct CodexProvider(Arc<Inner>);

struct TurnRequest {
    session_key: String,
    bin: String,
    args: Vec<String>,
    workspace: String,
    env: Vec<(String, String)>,
    handler: Handler,
    explicit_model: Option<String>,
    mode: Invocation,
    prompt: String,
    message: String,
    history: Vec<ChatMessage>,
    fallback_options: ExecOptions,
    allow_resume_fallback: bool,
    id_prefix: &'static str,
}

struct Spawned {
    child: Child,
    running: Arc<Running>,
    signals: mpsc::UnboundedReceiver<Signal>,
}

/// The message Bun puts on a spawn failure.
fn spawn_error(bin: &str, error: &std::io::Error) -> String {
    match error.kind() {
        std::io::ErrorKind::NotFound => format!("ENOENT: no such file or directory, posix_spawn '{bin}'"),
        std::io::ErrorKind::PermissionDenied => format!("EACCES: permission denied, posix_spawn '{bin}'"),
        _ => error.to_string(),
    }
}

fn send_signal(child: &mut Child, signal: Signal) {
    #[cfg(unix)]
    {
        // `id` is gone once the child is reaped, so the pid cannot be another's.
        if let Some(pid) = child.id().and_then(|p| libc::pid_t::try_from(p).ok()) {
            let number = match signal {
                Signal::Interrupt => libc::SIGINT,
                Signal::Terminate => libc::SIGTERM,
                Signal::Kill => libc::SIGKILL,
            };
            // SAFETY: a plain syscall on our own, not yet reaped, child.
            unsafe { libc::kill(pid, number) };
        }
    }
    #[cfg(not(unix))]
    {
        let _ = signal;
        let _ = child.start_kill();
    }
}

fn command(bin: &str, args: &[String], cwd: &str, env: &[(String, String)]) -> Command {
    let mut command = Command::new(bin);
    command.args(args).current_dir(cwd).env_clear().envs(env.iter().map(|(k, v)| (k, v))).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    command
}

/// The end of a line as Node's `readline` sees it: its length in bytes at `at`.
fn line_break(bytes: &[u8], at: usize) -> Option<usize> {
    match bytes[at] {
        b'\n' | b'\r' => Some(1),
        0xE2 if matches!(bytes.get(at + 1..at + 3), Some([0x80, 0xA8 | 0xA9])) => Some(3),
        _ => None,
    }
}

/// Splits a stream as `readline` does.
struct Lines<R> {
    from: R,
    pending: Vec<u8>,
    done: bool,
}

impl<R: AsyncRead + Unpin> Lines<R> {
    fn new(from: R) -> Self {
        Self { from, pending: Vec::new(), done: false }
    }

    async fn next(&mut self) -> Option<String> {
        let mut at = 0;
        loop {
            while at < self.pending.len() {
                if let Some(width) = line_break(&self.pending, at) {
                    let line = String::from_utf8_lossy(&self.pending[..at]).into_owned();
                    self.pending.drain(..at + width);
                    return Some(line);
                }
                at += 1;
            }
            if self.done {
                let rest = std::mem::take(&mut self.pending);
                return (!rest.is_empty()).then(|| String::from_utf8_lossy(&rest).into_owned());
            }
            // A chunk boundary can fall inside the three bytes of U+2028.
            at = self.pending.len().saturating_sub(2);
            let mut chunk = [0u8; 8192];
            match self.from.read(&mut chunk).await {
                Ok(0) | Err(_) => self.done = true,
                Ok(n) => self.pending.extend_from_slice(&chunk[..n]),
            }
        }
    }
}

fn error(handler: &Handler, error: String) {
    handler.event(StreamEvent::Error { error });
}

impl CodexProvider {
    /// `data_dir` is Bun's `DATA_DIR`; `db` must own [`OWNED_TABLES`].
    pub fn new(config: CodexConfig, host: Arc<dyn CodexHost>, db: Db, data_dir: PathBuf) -> Self {
        Self(Arc::new(Inner { config, host, db, data_dir, started: AtomicBool::new(false), sessions: Mutex::default(), spawning: tokio::sync::Mutex::new(()) }))
    }

    /// Is this session's `codex exec` running here?
    pub fn owns_session(&self, session_key: &str) -> bool {
        lock(&self.0.sessions).children.contains_key(session_key)
    }

    pub async fn fork_point(&self, session_key: &str) -> Result<Option<(String, String)>, ProviderError> {
        let root = self.0.sessions_root();
        fork::fork_point(&self.0.db, &root, session_key).await.map_err(|e| ProviderError(e.to_string()))
    }

    pub fn model_info(&self) -> Map<String, Value> {
        models::model_info(&self.0.catalog())
    }

    /// The only directory the global coordinator's process sees.
    pub fn orchestrator_workspace(&self) -> String {
        let dir = self.0.data_dir.join("orchestrator-cwd");
        // Codex reports a missing directory itself, if it matters.
        let _ = std::fs::create_dir_all(&dir);
        dir.to_string_lossy().into_owned()
    }
}

impl Inner {
    fn env(&self, key: &str) -> Option<String> {
        self.host.env(key)
    }

    fn set_env(&self, key: &str) -> Option<String> {
        self.env(key).filter(|v| !v.is_empty())
    }

    fn safe_env(&self) -> Vec<(String, String)> {
        let mut env: Vec<(String, String)> = ENV_ALLOWLIST.iter().filter_map(|k| Some((k.to_string(), self.set_env(k)?))).collect();
        for (key, value) in self.host.egress_env() {
            env.retain(|(k, _)| *k != key);
            env.push((key, value));
        }
        env
    }

    fn catalog(&self) -> Vec<models::CodexModel> {
        models::read_models(&models::codex_home(|k| self.env(k)).join("models_cache.json"))
    }

    fn configured_model(&self) -> Option<String> {
        models::read_configured_model(&models::codex_home(|k| self.env(k)).join("config.toml"))
    }

    fn sessions_root(&self) -> PathBuf {
        session::sessions_root(|k| self.env(k))
    }

    fn workspace(&self) -> String {
        self.config.default_workspace.clone().filter(|w| !w.is_empty()).or_else(|| self.set_env("HOME")).unwrap_or_else(|| "/tmp".into())
    }

    async fn topic_column(&self, column: &'static str, session_key: &str) -> Option<String> {
        let session_key = session_key.to_string();
        let sql = format!("SELECT {column} FROM topics WHERE session_key = ? LIMIT 1");
        self.db.read(move |c| c.query_row(&sql, [session_key], |r| r.get::<_, Option<String>>(0)).optional()).await.ok().flatten().flatten()
    }

    async fn save_thread_id(&self, session_key: &str, thread_id: &str) -> bool {
        let (session_key, thread_id, now) = (session_key.to_string(), thread_id.to_string(), js::iso_time(js::now_ms()));
        let saved = self.db.write(move |c| {
            c.execute(
                "INSERT INTO codex_sessions (session_key, codex_thread_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)
                 ON CONFLICT(session_key) DO UPDATE SET codex_thread_id = excluded.codex_thread_id, updated_at = excluded.updated_at",
                [session_key, thread_id, now],
            )
        });
        // A database hiccup only means the next turn starts fresh.
        saved.await.is_ok()
    }

    async fn forget_thread_id(&self, session_key: &str) {
        let session_key = session_key.to_string();
        let _ = self.db.write(move |c| c.execute("DELETE FROM codex_sessions WHERE session_key = ?", [session_key])).await;
    }

    fn child(&self, session_key: &str) -> Option<Arc<Running>> {
        lock(&self.sessions).children.get(session_key).cloned()
    }

    /// SIGKILL after the grace, if the session still holds this child.
    fn kill_later(self: &Arc<Self>, session_key: String, running: Arc<Running>) {
        let inner = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(KILL_GRACE).await;
            if inner.child(&session_key).is_some_and(|c| Arc::ptr_eq(&c, &running)) {
                running.signal(Signal::Kill);
            }
        });
    }

    fn cancel_waiting(&self, session_key: &str) {
        let ticket = lock(&self.sessions).waiting.get(session_key).cloned();
        if let Some(ticket) = ticket {
            ticket.cancelled.store(true, Ordering::SeqCst);
            ticket.wake.notify_one();
        }
    }

    fn interrupt(self: &Arc<Self>, session_key: &str) {
        self.cancel_waiting(session_key);
        let (child, state) = {
            let sessions = lock(&self.sessions);
            (sessions.children.get(session_key).cloned(), sessions.states.get(session_key).cloned())
        };
        let Some(child) = child else { return };
        if let Some(state) = state {
            lock(&state).aborted = true;
        }
        child.signal(Signal::Interrupt);
        self.kill_later(session_key.to_string(), child);
    }

    /// Waits for the previous child of the session; `false` when a Stop arrived
    /// meanwhile and the send must write nothing.
    async fn wait_for_previous(&self, session_key: &str) -> bool {
        if self.child(session_key).is_none() {
            return true;
        }
        let ticket = Arc::new(Ticket::default());
        lock(&self.sessions).waiting.insert(session_key.to_string(), ticket.clone());
        while !ticket.cancelled.load(Ordering::SeqCst) {
            let Some(child) = self.child(session_key) else { break };
            let mut closed = child.closed.subscribe();
            tokio::select! {
                _ = closed.wait_for(|c| *c) => {}
                () = ticket.wake.notified() => {}
            }
        }
        let mut sessions = lock(&self.sessions);
        if sessions.waiting.get(session_key).is_some_and(|t| Arc::ptr_eq(t, &ticket)) {
            sessions.waiting.remove(session_key);
        }
        !ticket.cancelled.load(Ordering::SeqCst)
    }

    /// Spawns the child and registers it as the session's turn.
    fn spawn(self: &Arc<Self>, request: &TurnRequest) -> (Result<Spawned, std::io::Error>, Arc<Mutex<TurnState>>) {
        let state = Arc::new(Mutex::new(TurnState {
            started_at: js::now_ms(),
            model: request.explicit_model.clone().filter(|m| !m.is_empty()),
            id_prefix: request.id_prefix.to_string(),
            forking: matches!(request.mode, Invocation::Fork(_)),
            ..Default::default()
        }));
        let spawned = command(&request.bin, &request.args, &request.workspace, &request.env).spawn().map(|child| {
            if let Some(pid) = child.id() {
                // A card's CLI steps aside for the person.
                self.host.demote_agent_cli(&request.session_key, &request.workspace, pid);
            }
            let (signals, received) = mpsc::unbounded_channel();
            let running = Arc::new(Running { signals, exited: watch::Sender::new(false), closed: watch::Sender::new(false) });
            let mut sessions = lock(&self.sessions);
            sessions.children.insert(request.session_key.clone(), running.clone());
            sessions.states.insert(request.session_key.clone(), state.clone());
            Spawned { child, running, signals: received }
        });
        (spawned, state)
    }

    /// Reads one child to its end. `None`: it was killed by a signal.
    async fn supervise(self: &Arc<Self>, request: &TurnRequest, spawned: Spawned, full_text: &mut String, stderr: &mut Vec<u8>) -> Option<i32> {
        let Spawned { mut child, running, mut signals } = spawned;
        let session_key = request.session_key.as_str();
        let handler = &request.handler;

        let runtime = tokio::runtime::Handle::current();
        let on_expired: Box<dyn FnOnce() + Send> = {
            let (inner, running, handler, session_key) = (self.clone(), running.clone(), handler.clone(), session_key.to_string());
            Box::new(move || {
                running.signal(Signal::Terminate);
                error(&handler, "Codex turn timed out after 30 minutes".into());
                let _guard = runtime.enter();
                inner.kill_later(session_key, running);
            })
        };
        let deadline = self.host.arm_turn_timeout(session_key, on_expired);
        let note = || deadline.note_activity();

        if let Some(mut stdin) = child.stdin.take() {
            let prompt = request.prompt.clone();
            // An early exit of the CLI is reported by its close.
            tokio::spawn(async move {
                let _ = stdin.write_all(prompt.as_bytes()).await;
                let _ = stdin.shutdown().await;
            });
        }
        let (stdout, errors) = (child.stdout.take(), child.stderr.take());
        let lines = async {
            let Some(stdout) = stdout else { return };
            let mut reader = Lines::new(stdout);
            while let Some(line) = reader.next().await {
                note();
                self.line(session_key, handler, full_text, &line).await;
            }
        };
        let tail = async {
            let Some(mut errors) = errors else { return };
            let mut chunk = [0u8; 4096];
            while let Ok(n @ 1..) = errors.read(&mut chunk).await {
                note();
                stderr.extend_from_slice(&chunk[..n]);
                let over = stderr.len().saturating_sub(4096);
                stderr.drain(..over);
            }
        };
        let exit = async {
            let status = loop {
                tokio::select! {
                    status = child.wait() => break status,
                    Some(signal) = signals.recv() => send_signal(&mut child, signal),
                }
            };
            let _ = running.exited.send(true);
            status.ok().and_then(|s| s.code())
        };
        let (code, (), ()) = tokio::join!(exit, lines, tail);
        code
    }

    async fn line(&self, session_key: &str, handler: &Handler, full_text: &mut String, line: &str) {
        let trimmed = trim(line);
        if trimmed.is_empty() {
            return;
        }
        // Not JSON (`null` included): the CLI's plain text.
        let event = serde_json::from_str::<Value>(trimmed).ok().filter(|e| !e.is_null());
        let Some(event) = event else {
            let text = format!("{trimmed}\n");
            full_text.push_str(&text);
            handler.event(StreamEvent::TextDelta { text, full_text: full_text.clone() });
            return;
        };
        let state = lock(&self.sessions).states.get(session_key).cloned();
        let routed = {
            let context = RouteContext { host: self.host.as_ref(), session_key, config_model: self.config.model.as_deref() };
            let mut state = state.as_ref().map(|s| lock(s));
            route_event(&context, state.as_deref_mut(), &event, handler.as_ref(), full_text)
        };
        if let Some(surfaced) = routed.surfaced {
            full_text.push_str(&surfaced);
        }
        // Stored at once, so an aborted turn still leaves a resumable thread.
        if let Some((thread_id, forking)) = routed.thread_started {
            if self.save_thread_id(session_key, &thread_id).await && forking {
                self.host.consume_fork(session_key).await;
            }
        }
    }

    /// The patches of this turn's sub-agents, read back from their rollouts
    /// before the turn ends: stdout carries the primary thread only.
    fn report_subagent_changes(&self, state: &Mutex<TurnState>, handler: &Handler) {
        let (thread_id, since) = {
            let state = lock(state);
            (state.thread_id.clone(), state.started_at)
        };
        let Some(thread_id) = thread_id else { return };
        for change in session::read_subagent_file_changes(&self.sessions_root(), &thread_id, since as f64) {
            let name = if change.kind == "add" { "write" } else { "apply_patch" };
            let args = Map::from_iter([("file_path".to_string(), Value::from(change.path))]);
            handler.event(StreamEvent::ToolStart { tool_call_id: change.id.clone(), name: name.into(), args: Some(args) });
            handler.event(StreamEvent::ToolResult { tool_call_id: change.id, result: String::new(), is_error: Some(false) });
        }
    }

    /// One turn, with at most one fresh retry of a resume or fork that died.
    async fn run(self: Arc<Self>, mut request: TurnRequest, mut spawned: Result<Spawned, std::io::Error>, mut state: Arc<Mutex<TurnState>>) {
        let mut previous: Option<Arc<Running>> = None;
        loop {
            // A waiting send wakes only once the retry, if any, is registered.
            if let Some(previous) = previous.take() {
                let _ = previous.closed.send(true);
            }
            let (mut full_text, mut stderr) = (String::new(), Vec::new());
            let (code, running) = match spawned {
                Ok(child) => {
                    let running = child.running.clone();
                    (self.supervise(&request, child, &mut full_text, &mut stderr).await, Some(running))
                }
                Err(e) => {
                    error(&request.handler, spawn_error(&request.bin, &e));
                    (Some(-2), None)
                }
            };
            if let Some(running) = &running {
                let mut sessions = lock(&self.sessions);
                if sessions.children.get(&request.session_key).is_some_and(|c| Arc::ptr_eq(c, running)) {
                    sessions.children.remove(&request.session_key);
                }
                if sessions.states.get(&request.session_key).is_some_and(|s| Arc::ptr_eq(s, &state)) {
                    sessions.states.remove(&request.session_key);
                }
            }
            previous = running;
            self.report_subagent_changes(&state, &request.handler);
            let aborted = lock(&state).aborted;

            // A resume that died would die the same way forever.
            if code != Some(0) && !aborted && request.mode != Invocation::Fresh && request.allow_resume_fallback {
                self.forget_thread_id(&request.session_key).await;
                self.host.consume_fork(&request.session_key).await;
                request.args = args::exec_args(&request.fallback_options);
                request.prompt = self.prompt(&request.session_key, &request.history, &request.message, true);
                request.mode = Invocation::Fresh;
                request.allow_resume_fallback = false;
                request.id_prefix = "retry:";
                (spawned, state) = self.spawn(&request);
                continue;
            }

            let done = {
                let state = lock(&state);
                let text = trim(&full_text);
                DoneMessage {
                    usage: state.usage.clone(),
                    duration_ms: Some((js::now_ms() - state.started_at) as f64),
                    result: (!text.is_empty()).then(|| text.to_string()),
                    ..Default::default()
                }
            };
            if aborted {
                request.handler.event(StreamEvent::Aborted { message: Some(done) });
            } else if code == Some(0) {
                request.handler.event(StreamEvent::Done { message: Some(done) });
            } else {
                let code = code.map_or_else(|| "null".to_string(), |c| c.to_string());
                // The full error may hold tokens and paths: log it, do not show it.
                let text = String::from_utf8_lossy(&stderr);
                let lines: Vec<&str> = trim(&text).split('\n').collect();
                let tail = lines[lines.len().saturating_sub(3)..].join("\n");
                if !tail.is_empty() {
                    eprintln!("[codex] exit {code}: {tail}");
                }
                error(&request.handler, format!("Codex exited with code {code}"));
            }
            if let Some(previous) = previous {
                let _ = previous.closed.send(true);
            }
            return;
        }
    }

    fn prompt(&self, session_key: &str, history: &[ChatMessage], message: &str, fresh: bool) -> String {
        // A resumed thread carries its own context inside Codex.
        let preamble = if fresh { self.host.fresh_session_preamble(session_key, history) } else { String::new() };
        if preamble.is_empty() {
            message.to_string()
        } else {
            format!("{preamble}\n\n## Current message\n\n{message}")
        }
    }

    async fn send(self: &Arc<Self>, session_key: &str, message: &str, handler: Handler, options: SendOptions) -> SendOutcome {
        // One `codex exec` per thread at a time: two would write one rollout.
        let not_sent = SendOutcome { run_id: None, not_sent: Some(true) };
        let guard = loop {
            if !self.wait_for_previous(session_key).await {
                return not_sent;
            }
            let guard = self.spawning.lock().await;
            if self.child(session_key).is_none() {
                break guard;
            }
        };
        if self.host.is_global_orchestrator(session_key) && !self.host.is_eligible_global_orchestrator(session_key) {
            self.interrupt(session_key);
            error(&handler, "Global coordinator integrity is invalid; reopen it from the Kanban.".into());
            return SendOutcome::default();
        }
        let Some(bin) = bin::resolve(self.host.as_ref()) else {
            error(&handler, "Codex CLI not found. Install it and run `codex login`.".into());
            return SendOutcome::default();
        };

        let run_id = random_uuid();
        // A config.toml model missing from the account's catalog would die with a 400.
        let explicit_model = options.model.clone().or_else(|| self.config.model.clone()).or_else(|| {
            let catalog: Vec<String> = self.catalog().into_iter().map(|m| m.slug).collect();
            models::fallback_model(self.configured_model().as_deref(), &catalog)
        });

        let orchestrator = self.host.is_eligible_global_orchestrator(session_key);
        let policy = self.topic_column("mcp_policy", session_key).await;
        let bridge = self.host.mcp_bridge(session_key, topics_mcp_profile(orchestrator, policy.as_deref()));
        let workspace = if orchestrator {
            CodexProvider(self.clone()).orchestrator_workspace()
        } else {
            self.host.topic_workspace(session_key).filter(|w| !w.is_empty()).unwrap_or_else(|| self.workspace())
        };
        let effort = self.topic_column("effort", session_key).await;
        let reasoning_effort = self.host.reasoning_effort(effort.as_deref());

        let root = self.sessions_root();
        let stored = fork::thread_id(&self.db, session_key).await.ok().flatten();
        let pending = fork::fork_of(self.host.as_ref(), &root, session_key);
        let exists = stored.as_deref().is_some_and(|id| session::rollout_exists(&root, id));
        let mode = resolve_invocation(stored.as_deref(), exists, pending.as_ref());
        // A fork that cannot run is consumed: the copied history is the memory.
        if pending.is_some() && mode == Invocation::Fresh {
            self.host.consume_fork(session_key).await;
        }
        if stored.is_some_and(|s| !s.is_empty()) && mode == Invocation::Fresh {
            self.forget_thread_id(session_key).await;
        }

        let exec = ExecOptions {
            model: explicit_model.clone(),
            // The coordinator never inherits a global full access.
            approval_mode: if orchestrator { None } else { self.config.approval_mode.clone() },
            sandbox: orchestrator.then(|| "read-only".to_string()),
            isolated: orchestrator,
            bridge,
            reasoning_effort,
        };
        let argv = match &mode {
            Invocation::Resume(id) => args::resume_args(&exec, id),
            Invocation::Fork(parent) => args::fork_args(&exec, parent),
            Invocation::Fresh => args::exec_args(&exec),
        };
        let mut env = self.safe_env();
        if let Some(quota) = self.host.apply_job_quota(session_key, &mut env) {
            eprintln!("[codex] job quota for dispatched {session_key}: -j{quota}");
        }
        let history = options.history.unwrap_or_default();
        let prompt = self.prompt(session_key, &history, message, mode == Invocation::Fresh);
        let request = TurnRequest {
            session_key: session_key.to_string(),
            bin,
            args: argv,
            workspace,
            env,
            handler,
            explicit_model,
            allow_resume_fallback: mode != Invocation::Fresh,
            mode,
            prompt,
            message: message.to_string(),
            history,
            fallback_options: exec,
            id_prefix: "",
        };
        let (spawned, state) = self.spawn(&request);
        tokio::spawn(self.clone().run(request, spawned, state));
        drop(guard);
        SendOutcome { run_id: Some(run_id), not_sent: None }
    }

    /// A one-shot child in a process group of its own: the CLI may be a wrapper,
    /// and the deadline must close both and their pipes.
    async fn oneshot(&self, bin: &str, argv: &[String], workspace: &str, prompt: &str, timeout_ms: Option<u64>) -> Result<CompletionResult, ProviderError> {
        let mut command = command(bin, argv, workspace, &self.safe_env());
        #[cfg(unix)]
        command.process_group(0);
        let mut child = command.spawn().map_err(|e| ProviderError(spawn_error(bin, &e)))?;
        let pid = child.id();
        if let Some(mut stdin) = child.stdin.take() {
            let prompt = prompt.to_string();
            tokio::spawn(async move {
                let _ = stdin.write_all(prompt.as_bytes()).await;
                let _ = stdin.shutdown().await;
            });
        }
        let limit = Duration::from_millis(timeout_ms.unwrap_or(TURN_TIMEOUT_MS).clamp(1, TURN_TIMEOUT_MS));
        let output = child.wait_with_output();
        tokio::pin!(output);
        let output = match tokio::time::timeout(limit, &mut output).await {
            Ok(output) => output,
            Err(_) => {
                #[cfg(unix)]
                if let Some(group) = pid.and_then(|p| libc::pid_t::try_from(p).ok()).filter(|p| *p > 0) {
                    // SAFETY: a plain syscall on the group this call created.
                    unsafe { libc::kill(-group, libc::SIGKILL) };
                }
                // Elsewhere dropping the child leaves it; `taskkill` is the integration's.
                let _ = tokio::time::timeout(KILL_GRACE, &mut output).await;
                return Err(ProviderError("Codex completion timed out".into()));
            }
        };
        let output = output.map_err(|e| ProviderError(e.to_string()))?;
        if output.status.code() != Some(0) {
            let code = output.status.code().map_or_else(|| "null".to_string(), |c| c.to_string());
            let stderr = String::from_utf8_lossy(&output.stderr);
            if !stderr.is_empty() {
                eprintln!("[codex] complete exit {code}: {}", super::util::head_utf16(&stderr, 500));
            }
            return Ok(CompletionResult { content: format!("Error: Codex exited with code {code}"), error: Some(format!("exit {code}")), usage: None });
        }
        Ok(parse_oneshot(&String::from_utf8_lossy(&output.stdout)))
    }

    fn has_login(&self) -> bool {
        let home = self.set_env("CODEX_HOME").map(PathBuf::from).unwrap_or_else(|| Path::new(&self.env("HOME").unwrap_or_default()).join(".codex"));
        home.join("auth.json").exists() || home.join("credentials.json").exists() || self.set_env("CODEX_API_KEY").is_some() || self.set_env("OPENAI_API_KEY").is_some()
    }
}

/// The scratch directory of an isolated one-shot, removed however it ends.
struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[async_trait]
impl Provider for CodexProvider {
    fn name(&self) -> &str {
        "codex"
    }

    fn capabilities(&self) -> &[Capability] {
        // `history`: a fresh `codex exec` remembers nothing by itself.
        &[Capability::Streaming, Capability::CodingTasks, Capability::Tools, Capability::Sessions, Capability::Abort, Capability::History]
    }

    fn context_strategy(&self) -> Option<ContextStrategy> {
        Some(ContextStrategy::HistoryAware)
    }

    fn connected(&self) -> bool {
        self.0.started.load(Ordering::SeqCst) && bin::resolve(self.0.host.as_ref()).is_some()
    }

    fn start(&self) {
        self.0.started.store(true, Ordering::SeqCst);
        // Listen now, so the first turn already goes through it.
        self.0.host.egress_env();
    }

    async fn stop(&self) {
        self.0.started.store(false, Ordering::SeqCst);
        let children: Vec<Arc<Running>> = lock(&self.0.sessions).children.drain().map(|(_, c)| c).collect();
        let exits = children.into_iter().map(|child| async move {
            child.signal(Signal::Terminate);
            let mut exited = child.exited.subscribe();
            let gone = async {
                if tokio::time::timeout(KILL_GRACE, exited.wait_for(|e| *e)).await.is_err() {
                    child.signal(Signal::Kill);
                }
                let _ = exited.wait_for(|e| *e).await;
            };
            let _ = tokio::time::timeout(KILL_GRACE + Duration::from_millis(500), gone).await;
        });
        futures_util::future::join_all(exits).await;
    }

    async fn send_chat(&self, session_key: &str, message: &str, handler: Handler, options: SendOptions) -> Result<SendOutcome, ProviderError> {
        Ok(self.0.send(session_key, message, handler, options).await)
    }

    async fn complete(&self, messages: Vec<ChatMessage>, options: CompletionOptions) -> Result<CompletionResult, ProviderError> {
        let inner = &self.0;
        let Some(bin) = bin::resolve(inner.host.as_ref()) else { return Ok(CompletionResult { content: "Codex CLI not found.".into(), ..Default::default() }) };
        let prompt = messages
            .iter()
            .map(|m| match m.role {
                ChatRole::System => format!("[System]\n{}", m.content),
                ChatRole::Assistant => format!("[Assistant]\n{}", m.content),
                ChatRole::User => m.content.clone(),
            })
            .collect::<Vec<_>>()
            .join("\n\n");
        let scratch = if options.isolated == Some(true) {
            let dir = inner.set_env("TMPDIR").map(PathBuf::from).unwrap_or_else(std::env::temp_dir).join(format!("topics-codex-classifier-{}", &random_uuid()[..8]));
            std::fs::create_dir(&dir).map_err(|e| ProviderError(e.to_string()))?;
            Some(Scratch(dir))
        } else {
            None
        };
        let workspace = scratch.as_ref().map(|s| s.0.to_string_lossy().into_owned()).unwrap_or_else(|| inner.workspace());
        let model = options.model.clone().or_else(|| inner.config.model.clone());
        let argv = args::oneshot_args(model.as_deref(), options.reasoning_effort.as_deref(), scratch.is_some());
        inner.oneshot(&bin, &argv, &workspace, &prompt, options.timeout_ms).await
    }

    fn is_turn_process_alive(&self, session_key: &str) -> Option<bool> {
        Some(self.0.child(session_key).is_some_and(|c| !*c.exited.borrow()))
    }

    async fn abort(&self, session_key: &str, _run_id: Option<&str>, _reason: AbortReason) -> Result<(), ProviderError> {
        // Outside the lock: the send holding it may be the one waiting.
        self.0.cancel_waiting(session_key);
        let _guard = self.0.spawning.lock().await;
        self.0.interrupt(session_key);
        Ok(())
    }

    /// `/clear`: the next turn starts a new thread.
    async fn reset_session(&self, session_key: &str) -> Result<(), ProviderError> {
        self.abort(session_key, None, AbortReason::User).await?;
        self.0.forget_thread_id(session_key).await;
        eprintln!("[codex] resetSession: {session_key} starts a new thread on the next turn");
        Ok(())
    }

    async fn diagnose(&self) -> Option<Diagnostic> {
        let probe = match bin::resolve(self.0.host.as_ref()) {
            Some(path) => self.0.host.probe_binary(&path).await,
            None => Default::default(),
        };
        let requirement = |key: &str, label: &str, present: bool, hint: &str| Requirement { key: key.into(), label: label.into(), present, hint: (!present).then(|| hint.to_string()) };
        let requirements = vec![
            requirement("codex-cli", "Codex CLI installed", probe.available, "Install Codex.app or run: brew install openai-codex"),
            requirement("codex-session", "Active Codex session", self.0.has_login(), "Run in terminal: codex login"),
        ];
        let ready = requirements.iter().all(|r| r.present);
        Some(Diagnostic {
            name: "codex".into(),
            status: if ready { ProviderStatus::Ready } else { ProviderStatus::Unavailable },
            is_default: None,
            binary_path: probe.path,
            version: probe.version,
            models_count: None,
            requirements,
            last_error: None,
        })
    }

    async fn list_models(&self) -> Option<Result<Vec<String>, ProviderError>> {
        Some(Ok(self.0.catalog().into_iter().map(|m| m.slug).collect()))
    }

    fn effort_tier(&self) -> Option<String> {
        self.0.host.reasoning_effort(None)
    }

    fn completion_model(&self, options: &CompletionOptions) -> Option<String> {
        Some(options.model.clone().or_else(|| self.0.config.model.clone()).or_else(|| self.0.configured_model()).unwrap_or_default())
    }

    fn model_context_windows(&self) -> BTreeMap<String, f64> {
        models::context_windows(&self.0.catalog())
    }
}


#[cfg(all(test, unix))]
mod tests {
    use super::super::fake::FakeHost;
    use super::*;
    use serde_json::json;
    use std::os::unix::fs::PermissionsExt;

    struct Fixture {
        dir: PathBuf,
        host: FakeHost,
        provider: CodexProvider,
        events: Arc<Mutex<Vec<StreamEvent>>>,
        handler: Handler,
    }

    fn fixture(name: &str, script: &str, extra: Value) -> Fixture {
        let dir = std::env::temp_dir().join(format!("codex-{name}-{}", random_uuid()));
        std::fs::create_dir_all(&dir).unwrap();
        let bin = dir.join("codex");
        std::fs::write(&bin, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let database = dir.join("topics.db");
        let db = topics_server_core::rusqlite::Connection::open(&database).unwrap();
        db.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE codex_sessions (session_key TEXT PRIMARY KEY, codex_thread_id TEXT, created_at TEXT, updated_at TEXT);
             CREATE TABLE topics (session_key TEXT, mcp_policy TEXT, effort TEXT);
             INSERT INTO codex_sessions VALUES ('s', 'kept', 'now', 'now');",
        )
        .unwrap();
        let mut spec = json!({ "env": { "CODEX_BIN": bin.to_str().unwrap(), "CODEX_HOME": dir.to_str().unwrap(), "PATH": "/usr/bin:/bin" } });
        for (key, value) in extra.as_object().unwrap() {
            spec[key] = value.clone();
        }
        let host = FakeHost::new(spec);
        let db = Db::new(Some(database), OWNED_TABLES.iter().map(|t| t.to_string()));
        let config = CodexConfig { default_workspace: Some(dir.to_string_lossy().into_owned()), ..Default::default() };
        let provider = CodexProvider::new(config, Arc::new(host.clone()), db, dir.clone());
        let events: Arc<Mutex<Vec<StreamEvent>>> = Arc::default();
        let seen = events.clone();
        let handler: Handler = Arc::new(move |e: StreamEvent| seen.lock().unwrap().push(e));
        Fixture { dir, host, provider, events, handler }
    }

    impl Fixture {
        async fn send(&self) -> SendOutcome {
            self.provider.send_chat("s", "hello", self.handler.clone(), SendOptions::default()).await.unwrap()
        }

        async fn errors(&self, wanted: usize) -> Vec<String> {
            for _ in 0..500 {
                let errors: Vec<String> = self.events.lock().unwrap().iter().filter_map(|e| if let StreamEvent::Error { error } = e { Some(error.clone()) } else { None }).collect();
                if errors.len() >= wanted {
                    return errors;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            panic!("no error arrived");
        }

        async fn stored(&self) -> Option<String> {
            fork::thread_id(&self.provider.0.db, "s").await.unwrap()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn reset_stops_the_turn_and_forgets_the_thread() {
        let f = fixture("reset", "exec sleep 30", json!({}));
        // A stored thread with no rollout is dropped at the send.
        f.send().await;
        assert_eq!(f.stored().await, None);
        assert_eq!(f.provider.is_turn_process_alive("s"), Some(true));
        f.provider.0.save_thread_id("s", "t").await;
        f.provider.reset_session("s").await.unwrap();
        assert_eq!(f.stored().await, None);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn stop_ends_every_child() {
        let f = fixture("stop", "exec sleep 30", json!({}));
        f.send().await;
        let started = std::time::Instant::now();
        f.provider.stop().await;
        assert!(started.elapsed() < KILL_GRACE);
        assert!(!f.provider.owns_session("s"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_silent_turn_times_out_and_says_so() {
        let f = fixture("timeout", "exec sleep 30", json!({ "timeoutMs": 100 }));
        f.send().await;
        assert_eq!(f.errors(2).await, ["Codex turn timed out after 30 minutes", "Codex exited with code null"]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_broken_coordinator_is_refused_before_any_spawn() {
        let f = fixture("coordinator", "exit 0", json!({ "orchestrator": true }));
        assert_eq!(f.send().await.run_id, None);
        assert_eq!(f.errors(1).await, ["Global coordinator integrity is invalid; reopen it from the Kanban."]);
        assert!(f.host.called().is_empty());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_coordinator_runs_read_only_in_a_folder_of_its_own() {
        let script = "printf '%s|' \"$PWD\" \"$@\"; echo";
        let f = fixture("eligible", script, json!({ "orchestrator": true, "eligible": true }));
        f.send().await;
        for _ in 0..500 {
            let done = f.events.lock().unwrap().iter().find_map(|e| if let StreamEvent::Done { message: Some(m) } = e { m.result.clone() } else { None });
            if let Some(result) = done {
                assert!(result.contains("orchestrator-cwd|exec|--json|--skip-git-repo-check|--ignore-user-config|--ignore-rules|--sandbox|read-only|"), "{result}");
                assert_eq!(f.host.called()[0], "bridge s global-orchestrator");
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the turn did not end");
    }

    #[tokio::test]
    async fn a_line_split_across_reads_stays_one() {
        let (mut writer, reader) = tokio::io::duplex(4);
        tokio::spawn(async move { writer.write_all("ab\u{2028}c\r\n\ndé".as_bytes()).await });
        let mut lines = Lines::new(reader);
        let mut read = Vec::new();
        while let Some(line) = lines.next().await {
            read.push(line);
        }
        assert_eq!(read, ["ab", "c", "", "", "dé"]);
    }
}
