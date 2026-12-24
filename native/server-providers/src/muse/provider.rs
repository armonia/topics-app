//! `MuseProvider`: one `muse exec --json` per message, resumed by session id.

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::mcp_config::{self, TempDir};
use super::ports::{MuseHost, TurnDeadline};
use super::store::MuseStore;
use super::wire::{self, TurnState};
use super::{args, js, models, Env};
use crate::api::*;
use crate::core::procs::random_uuid;

/// SIGINT or SIGTERM first, SIGKILL after this.
pub const KILL_GRACE: Duration = Duration::from_secs(3);
/// `PROVIDER_TURN_TIMEOUT_MS`, the ceiling of a one-shot.
const TURN_TIMEOUT_MS: u64 = 30 * 60 * 1000;
const STEP_TIMEOUT_MS: i64 = 5 * 60 * 1000;
const STEP_CHECK_MS: i64 = 15_000;

#[derive(Debug, Clone, Default)]
pub struct MuseConfig {
    pub model: Option<String>,
    /// `auto` or `full-access`.
    pub approval_mode: Option<String>,
    pub default_workspace: Option<String>,
}

#[derive(Debug, Clone, Copy)]
enum Signal {
    Interrupt,
    Terminate,
    Kill,
}

fn send(child: &mut Child, signal: Signal) {
    #[cfg(unix)]
    if let Some(pid) = child.id().and_then(|p| libc::pid_t::try_from(p).ok()) {
        let number = match signal {
            Signal::Interrupt => libc::SIGINT,
            Signal::Terminate => libc::SIGTERM,
            Signal::Kill => libc::SIGKILL,
        };
        // SAFETY: the pid is of a child this task has not reaped yet.
        unsafe { libc::kill(pid, number) };
    }
    #[cfg(not(unix))]
    {
        let _ = signal;
        let _ = child.start_kill();
    }
}

/// The child that owns a session's turn.
#[derive(Clone)]
struct Active {
    id: u64,
    signals: mpsc::UnboundedSender<Signal>,
    exited: Arc<AtomicBool>,
    aborted: Arc<AtomicBool>,
    /// Cancelled once the child is closed and no longer the session's.
    closed: CancellationToken,
}

#[derive(Default)]
struct Sessions {
    active: HashMap<String, Active>,
    /// A send being set up, so a Stop reaches it before its child exists.
    waiting: HashMap<String, CancellationToken>,
    setup: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
}

struct Inner {
    config: MuseConfig,
    host: Arc<dyn MuseHost>,
    store: Arc<dyn MuseStore>,
    env: Env,
    started: AtomicBool,
    next: AtomicU64,
    sessions: Mutex<Sessions>,
}

#[derive(Clone)]
pub struct MuseProvider(Arc<Inner>);

/// What one spawn of the CLI needs; the fresh retry builds another.
struct Spawn {
    session_key: String,
    bin: String,
    session_id: String,
    workspace: String,
    env: BTreeMap<String, String>,
    bridge: Option<Value>,
    handler: Handler,
    model: Option<String>,
    message: String,
    history: Vec<ChatMessage>,
    effort: Option<String>,
    resume: bool,
}

/// `Number(env[name])` when it is a positive integer.
fn env_ms(env: &Env, name: &str, fallback: i64) -> i64 {
    env.get(name).and_then(|v| js::trim(v).parse::<f64>().ok()).filter(|n| *n > 0.0 && n.fract() == 0.0).map_or(fallback, |n| n as i64)
}

/// Bun's message for a CLI that could not be spawned, and the code its `close` reports.
fn spawn_error(bin: &str, error: &std::io::Error) -> (String, i32) {
    let errno = error.raw_os_error().unwrap_or(0);
    let message = match error.kind() {
        std::io::ErrorKind::NotFound => format!("ENOENT: no such file or directory, posix_spawn '{bin}'"),
        std::io::ErrorKind::PermissionDenied => format!("EACCES: permission denied, posix_spawn '{bin}'"),
        _ => error.to_string(),
    };
    (message, -errno)
}

fn prompt_file(prompt: &str) -> std::io::Result<(TempDir, String)> {
    let dir = TempDir::new("topics-muse-prompt-")?;
    let file = dir.0.join("prompt.md");
    std::fs::write(&file, prompt)?;
    let shown = topics_server_core::paths::text(&file);
    Ok((dir, shown))
}

impl MuseProvider {
    pub fn new(config: MuseConfig, host: Arc<dyn MuseHost>, store: Arc<dyn MuseStore>, env: Env) -> Self {
        Self(Arc::new(Inner { config, host, store, env, started: AtomicBool::new(false), next: AtomicU64::new(0), sessions: Mutex::default() }))
    }

    fn sessions(&self) -> MutexGuard<'_, Sessions> {
        self.0.sessions.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Is a child of ours running a turn of this session?
    pub fn owns_session(&self, session_key: &str) -> bool {
        self.sessions().active.contains_key(session_key)
    }

    /// Label, description and generation from the CLI's cache.
    pub fn model_info(&self) -> serde_json::Map<String, Value> {
        models::model_info(&self.catalog())
    }

    fn catalog(&self) -> Vec<models::MuseModel> {
        models::read_models(&models::catalog_dir(&self.0.env))
    }

    fn workspace_or_default(&self, topic: Option<String>) -> String {
        topic
            .filter(|w| !w.is_empty())
            .or_else(|| self.0.config.default_workspace.clone().filter(|w| !w.is_empty()))
            .or_else(|| js::truthy(&self.0.env, "HOME").map(String::from))
            .unwrap_or_else(|| "/tmp".into())
    }

    async fn prompt(&self, session_key: &str, message: &str, history: &[ChatMessage], fresh: bool) -> String {
        let preamble = if fresh { self.0.host.fresh_session_preamble(session_key, history).await } else { String::new() };
        if preamble.is_empty() {
            message.to_string()
        } else {
            format!("{preamble}\n\n## Current message\n\n{message}")
        }
    }

    /// Everything a turn decides before its child exists.
    async fn prepare(&self, session_key: &str, message: &str, handler: Handler, options: SendOptions, bin: String) -> Spawn {
        let host = &self.0.host;
        let store = &self.0.store;
        let model = options.model.or_else(|| self.0.config.model.clone());
        let workspace = self.workspace_or_default(host.topic_workspace(session_key).await);
        let effort = host.reasoning_effort(store.topic_effort(session_key).await.as_deref());

        let stored = store.session_id(session_key).await.filter(|id| !id.is_empty());
        let log_exists = stored.as_deref().is_some_and(|id| wire::session_log_exists(&self.0.env, id));
        let resumed = wire::resume_id(stored.as_deref(), log_exists).map(String::from);
        if stored.is_some() && resumed.is_none() {
            // Its log is gone: the pointer would resume an empty session forever.
            store.forget_session_id(session_key).await;
        }
        let mut env = wire::safe_env(&self.0.env);
        host.apply_job_quota(session_key, &mut env).await;
        // A bridge that cannot be built leaves the person's own servers.
        let bridge = match store.mcp_policy(session_key).await {
            Ok(policy) => host.bridge_spec(session_key, policy.as_deref() == Some("bridge-only")).await,
            Err(error) => Err(error),
        };
        let bridge = bridge.map(|spec| mcp_config::bridge_entry(&spec)).map_err(|e| eprintln!("[muse] MCP bridge config failed for {session_key}: {e}")).ok();
        Spawn {
            session_key: session_key.to_string(),
            bin,
            resume: resumed.is_some(),
            session_id: resumed.unwrap_or_else(random_uuid),
            workspace,
            env,
            bridge,
            handler,
            model,
            message: message.to_string(),
            history: options.history.unwrap_or_default(),
            effort,
        }
    }

    /// Spawns the child, makes it the session's and hands it to its task.
    /// Boxed: the fresh retry calls it again from the task it spawns.
    fn run(&self, turn: Spawn) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(self.spawn_turn(turn))
    }

    async fn spawn_turn(&self, turn: Spawn) {
        let prompt = self.prompt(&turn.session_key, &turn.message, &turn.history, !turn.resume).await;
        let (prompt_dir, file) = match prompt_file(&prompt) {
            Ok(written) => written,
            Err(error) => return turn.handler.event(StreamEvent::Error { error: error.to_string() }),
        };
        let argv = args::build(&args::ExecArgs {
            model: turn.model.as_deref(),
            session_id: &turn.session_id,
            reasoning_effort: turn.effort.as_deref(),
            workspace: Some(&turn.workspace),
            approval_mode: self.0.config.approval_mode.as_deref(),
            prompt_file: &file,
        });
        // Staged per spawn: the folder goes with this child.
        let staged = turn.bridge.as_ref().and_then(|bridge| {
            mcp_config::stage(bridge.clone(), &mcp_config::real_config_dir(&self.0.env))
                .map_err(|e| eprintln!("[muse] staging the MCP config failed for {}, running without the Topics bridge: {e}", turn.session_key))
                .ok()
        });
        let mut command = Command::new(&turn.bin);
        command.args(&argv).current_dir(&turn.workspace).env_clear().envs(&turn.env);
        if let Some(dir) = &staged {
            command.env("XDG_CONFIG_HOME", &dir.0);
        }
        command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let child = match command.spawn() {
            Ok(child) => child,
            Err(error) => return self.never_spawned(turn, &error).await,
        };
        if let Some(pid) = child.id() {
            self.0.host.demote_agent_cli(&turn.session_key, &turn.workspace, pid).await;
        }
        let (signals, inbox) = mpsc::unbounded_channel();
        let active = Active {
            id: self.0.next.fetch_add(1, Ordering::Relaxed),
            signals,
            exited: Arc::default(),
            aborted: Arc::default(),
            closed: CancellationToken::new(),
        };
        self.sessions().active.insert(turn.session_key.clone(), active.clone());
        self.0.store.save_session_id(&turn.session_key, &turn.session_id).await;
        let provider = self.clone();
        tokio::spawn(async move { provider.follow(turn, child, active, inbox, (prompt_dir, staged)).await });
    }

    /// A Bun defect, kept: a spawn that fails is reported twice (the `error`
    /// of the child, then its `close` with the errno as exit code), and the
    /// id of the session that never ran is stored.
    async fn never_spawned(&self, turn: Spawn, error: &std::io::Error) {
        let (message, code) = spawn_error(&turn.bin, error);
        self.0.store.save_session_id(&turn.session_key, &turn.session_id).await;
        turn.handler.event(StreamEvent::Error { error: message });
        if turn.resume {
            self.0.store.forget_session_id(&turn.session_key).await;
            return self.run(Spawn { session_id: random_uuid(), resume: false, ..turn }).await;
        }
        turn.handler.event(StreamEvent::Error { error: format!("Muse exited with code {code}") });
    }

    /// Reads the child until it closes, then decides how the turn ended.
    async fn follow(self, turn: Spawn, mut child: Child, active: Active, mut inbox: mpsc::UnboundedReceiver<Signal>, temps: (TempDir, Option<TempDir>)) {
        let started_at = Instant::now();
        let mut state = TurnState { model: turn.model.clone().filter(|m| !m.is_empty()), ..Default::default() };
        let mut full_text = String::new();
        let mut stderr_tail: Vec<u8> = Vec::new();
        let mut warned = false;
        let mut killed_by_us = false;
        let mut kill_at: Option<tokio::time::Instant> = None;
        drop(child.stdin.take());
        let mut stdout = child.stdout.take().map(BufReader::new);
        let mut stderr = child.stderr.take();
        let mut line: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 4096];
        let mut code: Option<Option<i32>> = None;
        let deadline: Box<dyn TurnDeadline> = self.0.host.arm_turn_deadline(&turn.session_key);
        let cap = env_ms(&self.0.env, "MUSE_STEP_TIMEOUT_MS", STEP_TIMEOUT_MS);
        let every = Duration::from_millis(env_ms(&self.0.env, "MUSE_STEP_CHECK_MS", STEP_CHECK_MS) as u64);
        let mut step_watch = tokio::time::interval_at(tokio::time::Instant::now() + every, every);
        let mut watching = true;
        let mut armed = true;

        while code.is_none() || stdout.is_some() || stderr.is_some() {
            tokio::select! {
                read = async { match stdout.as_mut() { Some(out) => out.read_until(b'\n', &mut line).await, None => std::future::pending().await } } => {
                    // A read cancelled half way leaves its bytes in `line`, so an
                    // empty read with a filled buffer is the last line.
                    let end = !matches!(read, Ok(n) if n > 0);
                    deadline.note_activity();
                    for piece in String::from_utf8_lossy(&line).split(['\n', '\r']) {
                        let piece = js::trim(piece);
                        if piece.is_empty() {
                            continue;
                        }
                        // Stdout is pure JSONL: a stray line may hold paths, never show it.
                        match serde_json::from_str::<Value>(piece) {
                            Ok(event) => {
                                if let Some(text) = state.route(&event, turn.handler.as_ref(), &full_text) {
                                    full_text.push_str(&text);
                                }
                            }
                            Err(_) if !warned => {
                                warned = true;
                                eprintln!("[muse] non-JSON stdout line ignored ({})", piece.chars().take(120).collect::<String>());
                            }
                            Err(_) => {}
                        }
                    }
                    line.clear();
                    if end {
                        stdout = None;
                    }
                }
                read = async { match stderr.as_mut() { Some(err) => err.read(&mut chunk).await, None => std::future::pending().await } } => {
                    match read {
                        Ok(n) if n > 0 => {
                            deadline.note_activity();
                            stderr_tail.extend_from_slice(&chunk[..n]);
                            let extra = stderr_tail.len().saturating_sub(4096);
                            stderr_tail.drain(..extra);
                        }
                        _ => stderr = None,
                    }
                }
                status = child.wait(), if code.is_none() => {
                    active.exited.store(true, Ordering::SeqCst);
                    code = Some(status.ok().and_then(|s| s.code()));
                    kill_at = None;
                }
                Some(signal) = inbox.recv(), if code.is_none() => send(&mut child, signal),
                () = deadline.expired(), if armed => {
                    armed = false;
                    killed_by_us = true;
                    send(&mut child, Signal::Terminate);
                    turn.handler.event(StreamEvent::Error { error: "Muse turn timed out after 30 minutes".into() });
                    kill_at = Some(tokio::time::Instant::now() + KILL_GRACE);
                }
                _ = step_watch.tick(), if watching => {
                    if self.0.host.is_human_hold(&turn.session_key) {
                        continue;
                    }
                    if let Some(name) = state.stalled_step(topics_server_core::js::now_ms(), cap) {
                        watching = false;
                        killed_by_us = true;
                        let minutes = (cap as f64 / 60000.0 + 0.5).floor();
                        send(&mut child, Signal::Terminate);
                        turn.handler.event(StreamEvent::Error { error: format!("Muse step \"{name}\" stalled for over {minutes} minutes") });
                        kill_at = Some(tokio::time::Instant::now() + KILL_GRACE);
                    }
                }
                () = async { match kill_at { Some(at) => tokio::time::sleep_until(at).await, None => std::future::pending().await } }, if code.is_none() => {
                    kill_at = None;
                    send(&mut child, Signal::Kill);
                }
            }
        }
        drop(deadline);
        drop(temps);
        let code = code.flatten();
        // Already reported: a fresh retry would hang the same way.
        if killed_by_us {
            self.release(&turn.session_key, active.id);
            return active.closed.cancel();
        }
        let aborted = active.aborted.load(Ordering::SeqCst);
        let terminal_failed = state.terminal.as_ref().filter(|t| t.status != "completed");

        // A resume that dies would die forever: forget the id and retry once,
        // fresh, with the history. The old child stays the session's until the
        // new one is, so a waiting send does not slip in between.
        if (code != Some(0) || terminal_failed.is_some()) && !aborted && turn.resume {
            self.0.store.forget_session_id(&turn.session_key).await;
            let retry = Spawn { session_id: random_uuid(), resume: false, ..turn };
            // A Stop that arrives meanwhile is for the retry too.
            if !active.aborted.load(Ordering::SeqCst) {
                let session_key = retry.session_key.clone();
                self.run(retry).await;
                // Only when the retry never spawned.
                self.release(&session_key, active.id);
            } else {
                self.release(&retry.session_key, active.id);
                retry.handler.event(StreamEvent::Aborted { message: None });
            }
            return active.closed.cancel();
        }
        self.release(&turn.session_key, active.id);

        // No usage on the wire: duration only.
        let mut done = DoneMessage { duration_ms: Some(started_at.elapsed().as_millis() as f64), ..Default::default() };
        let result = js::trim(state.terminal.as_ref().and_then(|t| t.text.as_deref()).unwrap_or(&full_text));
        done.result = Some(result.to_string()).filter(|r| !r.is_empty());

        let event = if aborted {
            StreamEvent::Aborted { message: Some(done) }
        } else if let Some(terminal) = terminal_failed {
            let error = match &terminal.reason {
                Some(reason) => format!("Muse run {}: {reason}", terminal.status),
                None => format!("Muse run {}", terminal.status),
            };
            StreamEvent::Error { error }
        } else if code == Some(0) {
            // A zero exit without the terminal event is a truncated stream.
            match state.terminal {
                Some(_) => StreamEvent::Done { message: Some(done) },
                None => StreamEvent::Error { error: "Muse turn ended without a terminal event".into() },
            }
        } else {
            // The stderr tail may carry tokens and paths: logged, not shown.
            let text = String::from_utf8_lossy(&stderr_tail);
            let lines: Vec<&str> = js::trim(&text).split('\n').collect();
            let tail = lines[lines.len().saturating_sub(3)..].join("\n");
            let code = code.map_or("null".into(), |c| c.to_string());
            if !tail.is_empty() {
                eprintln!("[muse] exit {code}: {tail}");
            }
            StreamEvent::Error { error: format!("Muse exited with code {code}") }
        };
        turn.handler.event(event);
        active.closed.cancel();
    }

    /// Forgets the child, unless a newer one took the session.
    fn release(&self, session_key: &str, id: u64) {
        let mut sessions = self.sessions();
        if sessions.active.get(session_key).is_some_and(|a| a.id == id) {
            sessions.active.remove(session_key);
        }
    }

    /// Marks the running turn aborted, SIGINT, SIGKILL after the grace.
    fn stop_turn(&self, session_key: &str) {
        let sessions = self.sessions();
        if let Some(waiting) = sessions.waiting.get(session_key) {
            waiting.cancel();
        }
        let Some(active) = sessions.active.get(session_key).cloned() else { return };
        drop(sessions);
        active.aborted.store(true, Ordering::SeqCst);
        let _ = active.signals.send(Signal::Interrupt);
        tokio::spawn(async move {
            tokio::select! {
                () = active.closed.cancelled() => {}
                () = tokio::time::sleep(KILL_GRACE) => { let _ = active.signals.send(Signal::Kill); }
            }
        });
    }
}

async fn drain(stream: Option<impl tokio::io::AsyncRead + Unpin>) -> String {
    let mut bytes = Vec::new();
    if let Some(mut stream) = stream {
        let _ = stream.read_to_end(&mut bytes).await;
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

const CAPABILITIES: &[Capability] = &[Capability::Streaming, Capability::CodingTasks, Capability::Tools, Capability::Sessions, Capability::Abort, Capability::History];

#[async_trait]
impl Provider for MuseProvider {
    fn name(&self) -> &str {
        "muse"
    }

    fn capabilities(&self) -> &[Capability] {
        CAPABILITIES
    }

    fn context_strategy(&self) -> Option<ContextStrategy> {
        Some(ContextStrategy::HistoryAware)
    }

    fn connected(&self) -> bool {
        self.0.started.load(Ordering::SeqCst) && self.0.host.muse_bin().is_some()
    }

    fn start(&self) {
        self.0.started.store(true, Ordering::SeqCst);
        eprintln!("[muse] Provider started");
    }

    async fn stop(&self) {
        self.0.started.store(false, Ordering::SeqCst);
        let children: Vec<Active> = self.sessions().active.drain().map(|(_, a)| a).collect();
        for child in &children {
            let _ = child.signals.send(Signal::Terminate);
        }
        for child in &children {
            if tokio::time::timeout(KILL_GRACE, child.closed.cancelled()).await.is_err() {
                let _ = child.signals.send(Signal::Kill);
                let _ = tokio::time::timeout(Duration::from_millis(500), child.closed.cancelled()).await;
            }
        }
        eprintln!("[muse] Provider stopped");
    }

    fn is_turn_process_alive(&self, session_key: &str) -> Option<bool> {
        Some(self.sessions().active.get(session_key).is_some_and(|a| !a.exited.load(Ordering::SeqCst)))
    }

    /// One `muse exec` per session: a send waits for the previous child to
    /// exit, and writes nothing when it is stopped meanwhile.
    async fn send_chat(&self, session_key: &str, message: &str, handler: Handler, options: SendOptions) -> Result<SendOutcome, ProviderError> {
        let stopped = SendOutcome { run_id: None, not_sent: Some(true) };
        let ticket = CancellationToken::new();
        let setup = {
            let mut sessions = self.sessions();
            sessions.waiting.insert(session_key.to_string(), ticket.clone());
            sessions.setup.entry(session_key.to_string()).or_default().clone()
        };
        let _one_at_a_time = setup.lock().await;
        loop {
            let closed = self.sessions().active.get(session_key).map(|a| a.closed.clone());
            let Some(closed) = closed else { break };
            tokio::select! {
                () = closed.cancelled() => tokio::task::yield_now().await,
                () = ticket.cancelled() => return Ok(stopped),
            }
        }
        if ticket.is_cancelled() {
            return Ok(stopped);
        }
        let Some(bin) = self.0.host.muse_bin() else {
            handler.event(StreamEvent::Error { error: "Muse CLI not found. Install it and run `muse login`.".into() });
            return Ok(SendOutcome::default());
        };
        let run_id = random_uuid();
        let turn = self.prepare(session_key, message, handler, options, bin).await;
        if ticket.is_cancelled() {
            return Ok(stopped);
        }
        self.run(turn).await;
        self.sessions().waiting.remove(session_key);
        if ticket.is_cancelled() {
            // The Stop landed while the child was being spawned.
            self.stop_turn(session_key);
        }
        Ok(SendOutcome { run_id: Some(run_id), not_sent: None })
    }

    async fn complete(&self, messages: Vec<ChatMessage>, options: CompletionOptions) -> Result<CompletionResult, ProviderError> {
        let Some(bin) = self.0.host.muse_bin() else {
            return Ok(CompletionResult { content: "Muse CLI not found.".into(), ..Default::default() });
        };
        let prompt: Vec<String> = messages
            .iter()
            .map(|m| match m.role {
                ChatRole::System => format!("[System]\n{}", m.content),
                ChatRole::Assistant => format!("[Assistant]\n{}", m.content),
                ChatRole::User => m.content.clone(),
            })
            .collect();
        let workspace = self.workspace_or_default(None);
        let said = |e: std::io::Error| ProviderError(e.to_string());
        let (_dir, file) = prompt_file(&prompt.join("\n\n")).map_err(said)?;
        let model = options.model.or_else(|| self.0.config.model.clone());
        let argv = args::build_single_shot(model.as_deref(), self.0.host.reasoning_effort(None).as_deref(), &file);
        let mut command = Command::new(&bin);
        command.args(&argv).current_dir(&workspace).env_clear().envs(wire::safe_env(&self.0.env));
        command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        #[cfg(unix)]
        command.process_group(0);
        let mut child = command.spawn().map_err(|e| ProviderError(spawn_error(&bin, &e).0))?;
        let pid = child.id();
        // Held open, as Bun holds it, until the child is gone.
        let stdin = child.stdin.take();
        let limit = Duration::from_millis(options.timeout_ms.unwrap_or(TURN_TIMEOUT_MS).clamp(1, TURN_TIMEOUT_MS));
        let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
        let whole = async { tokio::join!(drain(stdout), drain(stderr), child.wait()) };
        tokio::pin!(whole);
        let (finished, timed_out) = tokio::select! {
            done = &mut whole => (Some(done), false),
            () = tokio::time::sleep(limit) => (None, true),
        };
        let (stdout, stderr, status) = match finished {
            Some(done) => done,
            None => {
                #[cfg(unix)]
                if let Some(pid) = pid.and_then(|p| libc::pid_t::try_from(p).ok()) {
                    // SAFETY: a negative pid is the group this provider created.
                    unsafe { libc::kill(-pid, libc::SIGKILL) };
                }
                #[cfg(not(unix))]
                let _ = pid;
                whole.await
            }
        };
        drop(stdin);
        if timed_out {
            return Err(ProviderError("Muse completion timed out".into()));
        }
        let code = status.ok().and_then(|s| s.code());
        if code != Some(0) {
            let code = code.map_or("null".into(), |c| c.to_string());
            if !stderr.is_empty() {
                eprintln!("[muse] complete exit {code}: {}", stderr.chars().take(500).collect::<String>());
            }
            return Ok(CompletionResult { content: format!("Error: Muse exited with code {code}"), usage: None, error: Some(format!("exit {code}")) });
        }
        Ok(wire::parse_one_shot(&stdout))
    }

    async fn abort(&self, session_key: &str, _run_id: Option<&str>, _reason: AbortReason) -> Result<(), ProviderError> {
        self.stop_turn(session_key);
        Ok(())
    }

    /// `/clear`: a running turn stops and the next one starts a new session.
    async fn reset_session(&self, session_key: &str) -> Result<(), ProviderError> {
        self.stop_turn(session_key);
        self.0.store.forget_session_id(session_key).await;
        eprintln!("[muse] resetSession: {session_key} starts a new session on the next turn");
        Ok(())
    }

    async fn diagnose(&self) -> Option<Diagnostic> {
        let probe = match self.0.host.muse_bin() {
            Some(bin) => self.0.host.probe_binary(&bin).await,
            None => Default::default(),
        };
        let session = wire::has_stored_session(&self.0.env, &wire::auth_path(&self.0.env));
        let requirement = |key: &str, label: &str, present: bool, hint: &str| Requirement {
            key: key.into(),
            label: label.into(),
            present,
            hint: (!present).then(|| hint.into()),
        };
        let status = if probe.available && session { ProviderStatus::Ready } else { ProviderStatus::Unavailable };
        Some(Diagnostic {
            name: "muse".into(),
            status,
            is_default: None,
            binary_path: probe.path,
            version: probe.version,
            models_count: None,
            requirements: vec![
                requirement("muse-cli", "Muse CLI installed", probe.available, "Install Muse: https://www.meta.ai/code"),
                requirement("muse-session", "Active Muse session", session, "Run in terminal: muse login"),
            ],
            last_error: None,
        })
    }

    async fn list_models(&self) -> Option<Result<Vec<String>, ProviderError>> {
        Some(Ok(self.catalog().into_iter().map(|m| m.slug).collect()))
    }

    fn effort_tier(&self) -> Option<String> {
        self.0.host.reasoning_effort(None)
    }

    fn default_model(&self) -> Option<String> {
        let configured = models::configured_model(&models::settings_path(&self.0.env));
        Some(models::default_model(configured.as_deref(), &self.catalog()))
    }

    fn model_context_windows(&self) -> BTreeMap<String, f64> {
        models::context_windows(&self.catalog())
    }
}
