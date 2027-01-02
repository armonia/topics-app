//! The live terminals of the server without Bun: the roster, the one link to the
//! PTY bridge, activity, the routes and the pane socket. The pieces that are
//! already translated are used, not rewritten: the roster state, the screen, the
//! bridge client and the send rules come from `server-agents-around`; creating a
//! pane and reading the bridge's frames from `server-chat-api`.

mod codex;
mod host;
mod neighbours;
mod park;
mod ports;
mod reconcile;
mod registry;
mod routes;
mod socket;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};

use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, Notify};
use topics_server_agents_around::terminals::fleet_summary::FleetSessionRef;
use topics_server_agents_around::terminals::terminal_activity::{self, ActivityMarks};
use topics_server_agents_around::terminals::terminal_bridge_send::{self as send, DroppedInput};
use topics_server_agents_around::terminals::terminal_bridge_socket::{self as bridge_socket, BridgeClient, BridgeConfig};
use topics_server_agents_around::terminals::terminal_queries::{self as queries, TerminalWrite};
use topics_server_agents_around::terminals::terminal_screen::{render_screen, screen_to_text, TerminalScreen};
pub use topics_server_agents_around::terminals::terminal_state::TerminalSession;
use topics_server_agents_around::terminals::terminal_state::TerminalState;
use topics_server_agents_around::ports::TerminalEvents;
use topics_server_chat_api::terminal::bridge_messages::BridgeMessages;
use topics_server_chat_api::terminal::session_create::{self, SessionRequest};
use topics_server_chat_around::idempotency_cache::IdempotencyCache;
use topics_server_core::{js, Ctx};
use topics_server_system_around::processes::bridge::BridgeCreateAcks;

use crate::api::{Pending, TerminalError, TerminalInfo, TerminalPort};
pub use neighbours::{EndedTerminal, Neighbours, TrackedState};

type ExitListener = Box<dyn Fn(&TerminalInfo, Option<i64>) + Send + Sync>;

/// What goes out on a pane's socket.
pub(crate) enum Out {
    Text(String),
    Binary(Vec<u8>),
    Close(u16, String),
}

pub(crate) struct Socket {
    pub tx: mpsc::UnboundedSender<Out>,
    /// The device that opened it: a revoked device loses it.
    pub device: Option<String>,
}

#[derive(Default)]
pub(crate) struct Inner {
    /// `reviving` holds one lock per id, so that two revives make one PTY.
    pub state: TerminalState<Arc<tokio::sync::Mutex<()>>>,
    pub marks: ActivityMarks,
    pub sockets: HashMap<u64, Socket>,
    pub next_socket: u64,
    /// The E2E fixture that drops a PTY and keeps its row.
    pub orphaned: HashSet<String>,
    pub dropped: DroppedInput,
    /// The prompt fingerprint of a child whose `exit` is being handled.
    pub departed: HashMap<String, String>,
}

/// What activity transitions ask for, run once the roster is unlocked.
#[derive(Default)]
struct Deferred(std::cell::RefCell<Vec<Effect>>);

enum Effect {
    Broadcast(Value),
    Attention { id: String, kind: String, claude: Option<String>, busy: bool },
    NameCodex(String),
    NameOpencode(String),
}

impl TerminalEvents for Deferred {
    fn broadcast(&self, frame: &Value) {
        self.0.borrow_mut().push(Effect::Broadcast(frame.clone()));
    }
    fn attention(&self, id: &str, session: &TerminalSession, busy: bool) {
        let effect = Effect::Attention { id: id.into(), kind: session.kind.clone(), claude: session.claude_session_id.clone(), busy };
        self.0.borrow_mut().push(effect);
    }
    fn auto_name_codex(&self, rollout_id: &str) {
        self.0.borrow_mut().push(Effect::NameCodex(rollout_id.into()));
    }
    fn auto_name_opencode(&self, session_id: &str) {
        self.0.borrow_mut().push(Effect::NameOpencode(session_id.into()));
    }
}

pub struct Terminals {
    pub(crate) me: Weak<Terminals>,
    pub(crate) ctx: Ctx,
    pub(crate) root: PathBuf,
    pub(crate) inner: Mutex<Inner>,
    pub(crate) bridge: Arc<BridgeClient>,
    pub(crate) acks: BridgeCreateAcks,
    pub(crate) messages: BridgeMessages,
    pub(crate) neighbours: Arc<dyn Neighbours>,
    pub(crate) bins: host::Bins,
    /// The roster has been compared with the bridge (or the database).
    pub(crate) reconciled: AtomicBool,
    pub(crate) warming: AtomicU64,
    pub(crate) list_waiter: Mutex<Option<oneshot::Sender<Value>>>,
    pub(crate) listeners: Mutex<Vec<ExitListener>>,
    pub(crate) idle_wake: Notify,
    pub(crate) idempotency: Mutex<IdempotencyCache>,
    /// Where the timers run: some calls arrive on threads of nobody.
    pub(crate) runtime: tokio::runtime::Handle,
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(crate) fn uuid() -> String {
    let mut b = [0u8; 16];
    if getrandom::fill(&mut b).is_err() {
        // Only an id: the clock is enough if the system has no randomness to give.
        b = (std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)).to_le_bytes();
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

impl Terminals {
    /// `getPtyBridgeRuntimeStatus`.
    pub fn bridge_status(&self) -> serde_json::Value {
        self.bridge.runtime_status()
    }

    /// Every agent pane with the pid of its CLI, for the swap freezer.
    pub fn agent_cli_pids(&self) -> Vec<serde_json::Value> {
        queries::agent_pty_cli_pids(&lock(&self.inner).state)
    }

    /// Every terminal and every chat of `chats` with its pid, by name.
    pub fn running_sessions(&self, chats: Vec<(String, i64)>) -> Vec<FleetSessionRef> {
        queries::running_sessions(&lock(&self.inner).state, chats)
    }

    /// Needs a tokio runtime. `root` is the checkout the server runs from.
    pub fn new(ctx: Ctx, root: PathBuf, neighbours: Arc<dyn Neighbours>) -> Arc<Self> {
        let runtime = tokio::runtime::Handle::current();
        Arc::new_cyclic(|me: &Weak<Terminals>| {
            let cwd = std::env::current_dir().map(|d| d.to_string_lossy().into_owned()).unwrap_or_else(|_| root.to_string_lossy().into_owned());
            let config = BridgeConfig {
                socket: bridge_socket::socket_path(&host::var, &cwd, host::platform()),
                platform: host::platform().to_string(),
                tmp_dir: std::env::temp_dir().to_string_lossy().into_owned(),
                env: Box::new(host::var),
            };
            let bridge = BridgeClient::new(config, Arc::new(ports::BridgeSide::new(me.clone())));
            Terminals {
                me: me.clone(),
                ctx,
                root,
                inner: Mutex::default(),
                bridge,
                acks: BridgeCreateAcks::default(),
                messages: BridgeMessages::default(),
                neighbours,
                bins: host::Bins::default(),
                reconciled: AtomicBool::new(false),
                warming: AtomicU64::new(0),
                list_waiter: Mutex::default(),
                listeners: Mutex::default(),
                idle_wake: Notify::new(),
                idempotency: Mutex::default(),
                runtime,
            }
        })
    }

    /// Every route of the terminals, `/ws/terminal/:id` included.
    pub fn router(self: &Arc<Self>) -> axum::Router<Ctx> {
        routes::router(self.clone())
    }

    /// Connects to the bridge, compares the roster with it, and arms the timers.
    pub fn start(self: &Arc<Self>) {
        reconcile::start(self);
    }

    pub(crate) fn arc(&self) -> Option<Arc<Self>> {
        self.me.upgrade()
    }

    pub(crate) fn disabled(&self) -> bool {
        bridge_socket::is_pty_bridge_disabled(&host::var)
    }

    pub(crate) async fn ensure_bridge(&self) -> Result<(), String> {
        self.bridge.ensure().await
    }

    pub(crate) fn exists(&self, id: &str) -> bool {
        lock(&self.inner).state.sessions.contains_key(id)
    }

    pub(crate) fn session(&self, id: &str) -> Option<TerminalSession> {
        lock(&self.inner).state.sessions.get(id).cloned()
    }

    pub(crate) fn session_list(&self) -> Vec<TerminalSession> {
        lock(&self.inner).state.sessions.values().cloned().collect()
    }

    // ── To the PTY ──────────────────────────────────────────────────────────

    pub(crate) fn send_to_bridge(&self, message: Value) -> Result<(), String> {
        let kind = message["id"].as_str().and_then(|id| lock(&self.inner).state.sessions.get(id).map(|s| s.kind.clone()));
        send::send_to_bridge(&*self.bridge, |_| kind, message)
    }

    pub(crate) fn kill(&self, id: &str, reason: &str, caller: &str) {
        match send::send_terminal_kill(&*self.bridge, id, reason, caller) {
            Ok(()) => println!("{}", topics_server_fleet::processes::misc::format_terminal_kill_log(id, reason, caller, None)),
            Err(error) => eprintln!("[Terminal] killing {id} ({reason}) failed: {error}"),
        }
    }

    pub(crate) fn note_input(&self, id: &str) {
        lock(&self.inner).marks.note_input(id, js::now_ms());
    }

    /// Enter as its own key, once the TUI has taken the paste.
    pub(crate) fn enter_later(&self, id: String) {
        let Some(me) = self.arc() else { return };
        self.runtime.spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(queries::PASTE_ENTER_DELAY_MS)).await;
            if me.exists(&id) {
                if let Err(error) = me.send_to_bridge(json!({ "type": "write", "id": id, "data": "\r" })) {
                    eprintln!("[Terminal] Enter after a paste not sent to {id}: {error}");
                }
            }
        });
    }

    // ── Scrollback and screen ───────────────────────────────────────────────

    /// `getTerminalBuffer`: empty when the bridge did not hand it over.
    pub(crate) async fn text_buffer(&self, id: &str) -> String {
        let bytes = self.bridge.request_buffer(id).await.unwrap_or_default();
        String::from_utf8_lossy(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes)).into_owned()
    }

    pub(crate) async fn rendered(&self, id: &str, trim: bool) -> TerminalScreen {
        let stream = self.text_buffer(id).await;
        // Replaying at another width wraps where the program did not.
        let size = self.session(id).map(|s| (usize::from(s.cols), usize::from(s.rows)));
        render_screen(&stream, size.map(|s| s.0), size.map(|s| s.1), trim)
    }

    // ── Activity ────────────────────────────────────────────────────────────

    pub(crate) fn mark_activity(&self, id: &str) {
        let events = Deferred::default();
        terminal_activity::mark_activity(&mut lock(&self.inner).state, &events, id, js::now_ms());
        self.run(events);
        self.idle_wake.notify_one();
    }

    pub(crate) fn clear_activity(&self, id: &str) {
        let events = Deferred::default();
        {
            let mut inner = lock(&self.inner);
            let Inner { state, marks, .. } = &mut *inner;
            terminal_activity::clear_activity(state, marks, &events, id);
        }
        self.run(events);
    }

    fn run(&self, events: Deferred) {
        for effect in events.0.into_inner() {
            match effect {
                Effect::Broadcast(frame) => self.neighbours.broadcast(frame),
                Effect::Attention { id, kind, claude, busy } => self.neighbours.attention_activity(&id, &kind, claude.as_deref(), busy),
                Effect::NameCodex(rollout) => session_create::auto_name_codex_session(self, &rollout),
                Effect::NameOpencode(id) => session_create::auto_name_opencode_session(self, &id),
            }
        }
    }

    /// Fires the busy→idle transitions, for as long as the server runs.
    pub(crate) async fn idle_loop(self: Arc<Self>) {
        loop {
            let due = terminal_activity::next_idle_deadline(&lock(&self.inner).state);
            let Some(due) = due else {
                self.idle_wake.notified().await;
                continue;
            };
            let wait = std::time::Duration::from_millis((due - js::now_ms()).max(0) as u64);
            tokio::select! {
                () = tokio::time::sleep(wait) => {}
                () = self.idle_wake.notified() => continue,
            }
            let events = Deferred::default();
            terminal_activity::tick(&mut lock(&self.inner).state, &events, js::now_ms());
            self.run(events);
        }
    }

    // ── Roster ──────────────────────────────────────────────────────────────

    /// The rows of `GET /api/terminal/sessions` and of `terminal:sessions`.
    pub(crate) fn roster(&self, topic: Option<&str>) -> Vec<Value> {
        let mut rows: Vec<Value> = {
            let inner = lock(&self.inner);
            let state = &inner.state;
            state
                .sessions
                .values()
                .filter(|s| topic.is_none_or(|t| s.topic_id.as_deref() == Some(t)))
                .map(|s| {
                    let mut row = json!({
                        "id": s.id, "name": s.name, "createdAt": s.created_at, "cwd": s.cwd, "command": s.command,
                        "clients": state.session_sockets.get(&s.id).map_or(0, |set| set.len()),
                    });
                    if let Some(topic) = &s.topic_id {
                        row["topicId"] = topic.clone().into();
                    }
                    row["type"] = s.kind.clone().into();
                    row["claudeSessionId"] = json!(s.claude_session_id.as_deref().filter(|c| !c.is_empty()));
                    row["parentSessionKey"] = json!(s.parent_session_key.as_deref().filter(|p| !p.is_empty()));
                    row["busy"] = state.activity.get(&s.id).is_some_and(|a| a.busy).into();
                    row
                })
                .collect()
        };
        for row in &mut rows {
            if !row["parentSessionKey"].is_null() {
                if let Some(phase) = row["id"].as_str().and_then(|id| self.neighbours.child_phase(id)) {
                    row["subAgentPhase"] = phase;
                }
            }
        }
        rows
    }

    pub(crate) fn broadcast_roster(&self) {
        let sessions = self.roster(None);
        let reconciled = self.reconciled.load(Ordering::SeqCst);
        self.neighbours.broadcast(json!({ "type": "terminal:sessions", "sessions": sessions, "reconciled": reconciled }));
    }

    /// The git branch is not asked here: a worktree belongs to another crate.
    fn info(&self, s: &TerminalSession, busy: bool) -> TerminalInfo {
        TerminalInfo {
            id: s.id.clone(),
            name: s.name.clone(),
            cwd: s.cwd.clone(),
            session_type: s.kind.clone(),
            topic_id: s.topic_id.clone(),
            parent_session_key: s.parent_session_key.clone(),
            claude_session_id: s.claude_session_id.clone(),
            pty_pid: s.pty_pid,
            busy,
            created_at: s.created_at.clone(),
        }
    }

    pub(crate) fn exited(&self, session: &TerminalSession, exit_code: Option<i64>) {
        let info = self.info(session, false);
        for listener in lock(&self.listeners).iter() {
            listener(&info, exit_code);
        }
    }

    /// `createSession` for a caller inside the server.
    pub(crate) async fn create_session(&self, request: SessionRequest) -> Result<TerminalSession, String> {
        let me = self.arc().ok_or("the server is stopping")?;
        let created = session_create::create_session(me, request).await?;
        self.session(&created.id).ok_or_else(|| "the terminal ended while it was being created".to_string())
    }
}

impl TerminalPort for Terminals {
    fn create(&self, request: Value) -> Pending<'_, Result<TerminalInfo, TerminalError>> {
        Box::pin(async move {
            let failed = |status: u16, message: String| TerminalError { status, message };
            if self.disabled() {
                return Err(failed(503, "terminals not available in standalone mode".into()));
            }
            let mut request: SessionRequest = serde_json::from_value(request).map_err(|e| failed(400, format!("bad terminal request: {e}")))?;
            if request.id.is_empty() {
                request.id = uuid();
            }
            self.ensure_bridge().await.map_err(|e| failed(502, e))?;
            let session = self.create_session(request).await.map_err(|e| failed(502, e))?;
            self.broadcast_roster();
            Ok(self.info(&session, false))
        })
    }

    fn get(&self, id: &str) -> Option<TerminalInfo> {
        let inner = lock(&self.inner);
        let busy = inner.state.activity.get(id).is_some_and(|a| a.busy);
        inner.state.sessions.get(id).map(|s| self.info(s, busy))
    }

    fn list(&self) -> Vec<TerminalInfo> {
        let inner = lock(&self.inner);
        let state = &inner.state;
        state.sessions.values().map(|s| self.info(s, state.activity.get(&s.id).is_some_and(|a| a.busy))).collect()
    }

    fn write(&self, id: &str, data: String) -> Pending<'_, Result<(), TerminalError>> {
        let id = id.to_string();
        Box::pin(async move {
            if !self.exists(&id) {
                return Err(TerminalError { status: 404, message: "Terminal session not found".into() });
            }
            self.note_input(&id);
            self.send_to_bridge(json!({ "type": "write", "id": id, "data": data })).map_err(|message| TerminalError { status: 500, message })
        })
    }

    fn screen(&self, id: &str) -> Pending<'_, Option<String>> {
        let id = id.to_string();
        Box::pin(async move {
            if !self.exists(&id) {
                return None;
            }
            Some(screen_to_text(&self.rendered(&id, true).await))
        })
    }

    fn buffer(&self, id: &str) -> Pending<'_, Option<String>> {
        let id = id.to_string();
        Box::pin(async move {
            if !self.exists(&id) {
                return None;
            }
            Some(self.text_buffer(&id).await)
        })
    }

    fn close(&self, id: &str) -> Pending<'_, bool> {
        let id = id.to_string();
        Box::pin(async move { self.retire(&id, false, "terminal-delete") })
    }

    fn on_exit(&self, listener: Box<dyn Fn(&TerminalInfo, Option<i64>) + Send + Sync>) {
        lock(&self.listeners).push(listener);
    }

    fn submit(&self, id: &str, text: String) -> bool {
        let written = {
            let inner = lock(&self.inner);
            queries::write_topics_terminal(&inner.state, &*self.bridge, id, &text)
        };
        match written {
            Ok(TerminalWrite::SessionGone) => false,
            Ok(outcome) => {
                self.note_input(id);
                if outcome == TerminalWrite::SentEnterLater {
                    self.enter_later(id.to_string());
                }
                true
            }
            Err(error) => {
                eprintln!("[Terminal] write to {id} failed: {error}");
                true
            }
        }
    }

    fn kill_pty(&self, id: &str, reason: &str, caller: &str) {
        self.kill(id, reason, caller);
    }

    fn size(&self, id: &str) -> Option<(u16, u16)> {
        lock(&self.inner).state.sessions.get(id).map(|s| (s.cols, s.rows))
    }

    fn set_spawn_prompt_snippet(&self, id: &str, snippet: Option<String>) {
        if let Some(s) = lock(&self.inner).state.sessions.get_mut(id) {
            s.spawn_prompt_snippet = snippet;
        }
    }

    fn set_claude_session_id(&self, id: &str, claude_session_id: &str) {
        self.move_claude_session(id, claude_session_id);
    }

    fn roster_reconciled(&self) -> bool {
        self.reconciled.load(Ordering::SeqCst)
    }

    fn refresh_roster(&self) {
        self.broadcast_roster();
    }

    fn live_rows(&self) -> Vec<Value> {
        queries::topics_live_terminals(&lock(&self.inner).state)
    }

    fn owners(&self) -> Vec<Value> {
        queries::terminal_owners(&lock(&self.inner).state)
    }

    fn agent_cli_pids(&self) -> Vec<Value> {
        queries::agent_pty_cli_pids(&lock(&self.inner).state)
    }

    fn claude_sessions_for_detection(&self) -> Vec<Value> {
        queries::claude_sessions_for_detection(&lock(&self.inner).state)
    }

    fn session_snapshot(&self) -> Vec<Value> {
        queries::terminal_session_snapshot(&lock(&self.inner).state)
    }

    fn attached_count(&self) -> usize {
        queries::count_attached_sessions(&lock(&self.inner).state)
    }

    fn busy_agent_count(&self) -> usize {
        queries::count_busy_agent_terminals(&lock(&self.inner).state)
    }

    fn live_cwds(&self) -> Vec<String> {
        lock(&self.inner).state.sessions.values().filter(|s| !s.cwd.is_empty()).map(|s| s.cwd.clone()).collect()
    }

    fn claude_pty_idle_ms(&self, claude_session_id: &str) -> Option<i64> {
        terminal_activity::claude_session_pty_idle_ms(&lock(&self.inner).state, claude_session_id, js::now_ms())
    }

    fn note_claude_hook_session(&self, claude_session_id: &str) {
        if !self.session_list().iter().any(|s| s.claude_session_id.as_deref() == Some(claude_session_id)) {
            self.follow_claude_sessions(None);
        }
    }

    fn auto_name_claude(&self, claude_session_id: &str, transcript_path: Option<&str>) {
        session_create::auto_name_claude_session(self, claude_session_id, transcript_path);
    }

    fn retire_swept(&self, id: &str) -> bool {
        self.retire(id, true, "orphan-child-sweep")
    }

    fn park_child(&self, id: &str, threshold_ms: i64, before_kill: &dyn Fn()) -> bool {
        self.park_finished_child(id, threshold_ms, before_kill)
    }

    fn park_idle(&self, threshold_ms: i64) -> Value {
        self.park_idle_sessions(threshold_ms)
    }

    fn park_orphans(&self, ids: &[String], threshold_ms: i64) -> Value {
        self.park_orphan_sessions(ids, threshold_ms)
    }

    fn park_for_test(&self, id: &str, exit_code: Option<i64>) -> bool {
        self.park_now(id, exit_code)
    }

    fn orphan_for_test(&self, id: &str, session_type: &str) -> bool {
        self.orphan_now(id, session_type)
    }

    fn close_device_sockets(&self, device_id: &str) -> usize {
        let inner = lock(&self.inner);
        let open = inner.sockets.values().filter(|s| s.device.as_deref() == Some(device_id));
        open.filter(|s| s.tx.send(Out::Close(4003, "device revoked".into())).is_ok()).count()
    }
}
