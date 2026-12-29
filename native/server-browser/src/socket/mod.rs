//! `/ws/browser/:contextId`: `server/routes/ws-open.ts`, `ws-message.ts` and
//! `ws-close.ts` (the browser branch), `server/boot/browser.ts` and the browser
//! half of the heartbeat in `server/boot/terminals-ws.ts`.
//!
//! Two locks. `clients` (who is connected) is held for an instant and never
//! around another call: the engine's broadcast hook only takes this one. `state`
//! holds what Bun kept in the closures of its single thread; while it is held the
//! engine is only asked for plain reads, and everything async is spawned.

mod background;
mod delegate;
mod handoff;
mod host_viewport;
mod liveness;
mod message;
mod mirror;
mod pane;
mod recovery;
pub mod serve;
mod standing;
mod timer;
mod wait_host;
mod webrtc;

#[cfg(test)]
mod background_tests;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, Notify};
use tokio::time::Instant;
use topics_server_browser_api::NativePanes;

pub use background::{AgentOf, BackgroundKind, BackgroundPages, BackgroundWorld, ChatOf, ShellLink, ShellOrders};
pub use delegate::{uuid, Delegates, Executor, PaneState, PaneWait, OP_TIMEOUT, RETURN_TIMEOUT};
pub use handoff::{merge_storage_state, Handoff};
pub use standing::STANDING_EVERY;
pub use pane::{ChromiumPane, PaneBrowser, PaneResult};
pub use webrtc::{sidecar as webrtc_sidecar, PeerHandler, WebRtc};

use crate::cdp::lock;
use crate::state::StateStore;
use crate::viewport::{claimant_of, Arbiter, ViewportSocket};

pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);
pub const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(90);
const SCREENCAST_START_GRACE: Duration = Duration::from_millis(250);
/// A live view wants the freshest frame: past this backlog frames are dropped.
pub const FRAME_BACKLOG_BYTES: usize = 1_000_000;
/// Bun's `backpressureLimit`: past it a message is dropped, whatever it is.
const BACKLOG_LIMIT_BYTES: usize = 16 * 1024 * 1024;

/// What leaves for one socket, in order.
#[derive(Debug, Clone, PartialEq)]
pub enum Out {
    Text(String),
    Ping,
    Close(u16, String),
}

/// What the upgrade knows of who connected (`server/lib/ws-upgrade.ts`).
#[derive(Debug, Clone, Default)]
pub struct Upgrade {
    pub context: String,
    pub device_id: Option<String>,
    pub client_id: Option<String>,
    /// Was there a network between this socket and its peer.
    pub remote: bool,
    pub expects_executor: bool,
    pub expects_native_host: bool,
    /// A page no window is showing.
    pub background: Option<BackgroundKind>,
    /// The address the viewer's pane said it shows.
    pub url_hint: Option<String>,
}

enum Cast {
    Start,
    Stop,
    /// Stop, say so, and end.
    Close(oneshot::Sender<()>),
}

enum Job {
    Input { action: String, payload: Value },
    Resize { width: u32, height: u32, device_scale_factor: Option<f64> },
}

pub struct Socket {
    /// Unique in this process.
    pub n: u64,
    pub id: String,
    pub info: Upgrade,
    tx: mpsc::UnboundedSender<Out>,
    /// Bytes queued and not yet written.
    pub buffered: AtomicUsize,
    open: AtomicBool,
    /// Set when the server itself closes: the code of the close handler.
    server_close: Mutex<Option<u16>>,
    pub kill: Notify,
    last_pong: Mutex<Instant>,
    dom_render: AtomicBool,
    native_delegate: AtomicBool,
    /// The last `set_watching`; true until one arrives.
    watching: AtomicBool,
    stream_active: AtomicBool,
    cast_started: AtomicBool,
    cancelled: AtomicBool,
    cast: Mutex<Option<mpsc::UnboundedSender<Cast>>>,
    jobs: mpsc::UnboundedSender<Job>,
    webrtc_peers: Mutex<HashSet<String>>,
}

impl Socket {
    pub fn is_open(&self) -> bool {
        self.open.load(Ordering::SeqCst)
    }

    pub fn send_text(&self, text: String) -> bool {
        if !self.is_open() || self.buffered.load(Ordering::SeqCst) > BACKLOG_LIMIT_BYTES {
            return false;
        }
        self.buffered.fetch_add(text.len(), Ordering::SeqCst);
        self.tx.send(Out::Text(text)).is_ok()
    }

    pub fn send(&self, message: &Value) -> bool {
        self.send_text(message.to_string())
    }

    /// `ws.close(code, reason)`: nothing more is sent after it.
    pub fn close(&self, code: u16, reason: &str) {
        if self.open.swap(false, Ordering::SeqCst) {
            *lock(&self.server_close) = Some(code);
            let _ = self.tx.send(Out::Close(code, reason.to_owned()));
            self.kill.notify_one();
        }
    }

    pub fn server_close_code(&self) -> Option<u16> {
        *lock(&self.server_close)
    }

    pub fn touch(&self) {
        *lock(&self.last_pong) = Instant::now();
    }

    fn silent_for(&self) -> Duration {
        lock(&self.last_pong).elapsed()
    }

    fn viewport_socket(&self) -> ViewportSocket {
        ViewportSocket { id: self.id.clone(), device_id: self.info.device_id.clone(), client_id: self.info.client_id.clone(), remote: self.info.remote }
    }

    /// Who is behind the socket, for the viewport.
    fn device(&self) -> String {
        claimant_of(&self.viewport_socket()).device
    }

    fn is_native_delegate(&self) -> bool {
        self.native_delegate.load(Ordering::SeqCst)
    }

    fn is_mirror(&self) -> bool {
        self.dom_render.load(Ordering::SeqCst)
    }

    fn is_watching(&self) -> bool {
        self.watching.load(Ordering::SeqCst)
    }

    /// Does this socket count as a viewer of the shared session.
    fn is_viewer(&self) -> bool {
        !self.is_native_delegate() && self.is_watching()
    }
}

impl Executor for Socket {
    fn owner(&self) -> u64 {
        self.n
    }
    fn send(&self, message: Value) -> bool {
        Socket::send(self, &message)
    }
    /// `keepsExecutor`: a real pane always keeps its place. A background page
    /// gives way to a pane and to its own reconnection, but not to the
    /// background page of a second app.
    fn keeps(&self, next: &dyn Executor) -> bool {
        let second_app = next.background_client().is_some_and(|client| client != self.info.client_id.as_deref());
        self.is_open() && (self.info.background.is_none() || second_app)
    }
    fn background_client(&self) -> Option<Option<&str>> {
        self.info.background.map(|_| self.info.client_id.as_deref())
    }
}

#[derive(Default)]
struct State {
    arbiter: Arbiter,
    /// What each context was last told of its viewer count.
    published: HashMap<String, usize>,
    mirror: mirror::Mirror,
    waits: wait_host::Waits,
    liveness: liveness::Liveness,
    /// The 250 ms screencast timers, by socket.
    starting: HashMap<u64, timer::Timer>,
}

pub struct PaneHub {
    clients: Mutex<HashMap<String, Vec<Arc<Socket>>>>,
    state: Mutex<State>,
    delegates: Arc<Delegates>,
    laid: handoff::Laid,
    store: StateStore,
    browser: OnceLock<Arc<dyn PaneBrowser>>,
    devices: OnceLock<topics_server_core::Db>,
    bridge: Option<Arc<dyn WebRtc>>,
    next: AtomicU64,
    heartbeat: AtomicBool,
    me: Weak<PaneHub>,
}

impl PaneHub {
    pub fn new(store: StateStore, bridge: Option<Arc<dyn WebRtc>>) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            clients: Mutex::default(),
            state: Mutex::default(),
            delegates: Arc::default(),
            laid: Default::default(),
            store,
            browser: OnceLock::new(),
            devices: OnceLock::new(),
            bridge,
            next: AtomicU64::new(1),
            heartbeat: AtomicBool::new(false),
            me: me.clone(),
        })
    }

    /// The engine is built from hooks that need the hub, so it arrives after.
    pub fn attach(&self, browser: Arc<dyn PaneBrowser>) {
        let _ = self.browser.set(browser);
    }

    fn browser(&self) -> Option<Arc<dyn PaneBrowser>> {
        self.browser.get().cloned()
    }

    fn me(&self) -> Option<Arc<Self>> {
        self.me.upgrade()
    }

    pub fn delegates(&self) -> &Arc<Delegates> {
        &self.delegates
    }

    // ── Who is connected ──

    fn sockets(&self, context: &str) -> Vec<Arc<Socket>> {
        lock(&self.clients).get(context).cloned().unwrap_or_default()
    }

    /// A message for every open socket of a context (`broadcastToBrowserWs`).
    pub fn broadcast(&self, context: &str, message: &Value) {
        self.broadcast_except(context, message, None);
    }

    /// Is anybody looking at this context.
    pub fn is_watched(&self, context: &str) -> bool {
        !self.sockets(context).is_empty()
    }

    fn broadcast_except(&self, context: &str, message: &Value, except: Option<u64>) {
        let sockets = self.sockets(context);
        if sockets.is_empty() {
            return;
        }
        let text = message.to_string();
        for socket in sockets.iter().filter(|s| Some(s.n) != except) {
            socket.send_text(text.clone());
        }
    }

    /// `countSharedViewers`: never the delegate, never a pane off screen.
    pub fn viewer_count_except(&self, context: &str, except: Option<u64>) -> usize {
        self.sockets(context).iter().filter(|s| Some(s.n) != except && s.is_viewer()).count()
    }

    /// `hasAttachedPane`: an executor socket attaches when it has registered, and
    /// a card's tab hosted off screen is no pane at all.
    pub fn pane_attached(&self, context: &str) -> bool {
        self.sockets(context)
            .iter()
            .any(|s| s.is_open() && s.info.background != Some(BackgroundKind::Card) && !(s.info.expects_executor && !s.is_native_delegate()))
    }

    /// Is the executor of the context a page no window is showing?
    pub fn is_background(&self, context: &str) -> bool {
        self.sockets(context).iter().any(|s| s.is_native_delegate() && s.info.background.is_some())
    }

    /// `(contexts, sockets)` for `/api/system/status`.
    pub fn counts(&self) -> (usize, usize) {
        let clients = lock(&self.clients);
        (clients.len(), clients.values().map(Vec::len).sum())
    }

    /// Closes the sockets of a device whose access was revoked. SECURITY: the
    /// gate only judges the upgrade, so whoever serves revocation has to call
    /// this, or a revoked device keeps driving the page it already had open.
    pub fn close_device(&self, device: &str, code: u16, reason: &str) {
        let found: Vec<Arc<Socket>> = lock(&self.clients).values().flatten().filter(|s| s.info.device_id.as_deref() == Some(device)).cloned().collect();
        for socket in found {
            socket.close(code, reason);
        }
    }

    /// Send the count to the context if it moved.
    fn publish(&self, state: &mut State, context: &str, except: Option<u64>) {
        let count = self.viewer_count_except(context, None);
        if state.published.get(context) == Some(&count) {
            return;
        }
        state.published.insert(context.to_owned(), count);
        self.broadcast_except(context, &json!({ "type": "viewers", "count": count }), except);
    }

    // ── Open and close ──

    fn refresh_priority(&self, event: &str, context: &str) {
        if let Some(browser) = self.browser() {
            browser.refresh_priority(&format!("{event}: {context}"));
        }
    }

    pub fn open(&self, info: Upgrade, tx: mpsc::UnboundedSender<Out>) -> Option<Arc<Socket>> {
        let hub = self.me()?;
        let (cast_tx, cast_rx) = mpsc::unbounded_channel();
        let (job_tx, job_rx) = mpsc::unbounded_channel();
        let context = info.context.clone();
        let socket = Arc::new(Socket {
            n: self.next.fetch_add(1, Ordering::SeqCst),
            id: uuid(),
            info,
            tx,
            buffered: AtomicUsize::new(0),
            open: AtomicBool::new(true),
            server_close: Mutex::new(None),
            kill: Notify::new(),
            last_pong: Mutex::new(Instant::now()),
            dom_render: AtomicBool::new(false),
            native_delegate: AtomicBool::new(false),
            watching: AtomicBool::new(true),
            stream_active: AtomicBool::new(true),
            cast_started: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
            cast: Mutex::new(Some(cast_tx)),
            jobs: job_tx,
            webrtc_peers: Mutex::default(),
        });
        eprintln!("[WS][browser] Open: {} -> ctx {context}", socket.id);
        // Before anything below creates the context: it decides the engine.
        if let (Some(url), Some(browser)) = (&socket.info.url_hint, self.browser()) {
            browser.expect_url(&context, url);
        }
        hub.run_cast(&socket, cast_rx);
        hub.run_jobs(&socket, job_rx);
        let mut state = lock(&self.state);
        // Arrival order decides the viewport until somebody uses the page.
        state.arbiter.note_connect(&context, &claimant_of(&socket.viewport_socket()));
        lock(&self.clients).entry(context.clone()).or_default().push(socket.clone());
        if !self.watch_standing(&socket) {
            drop(state);
            self.refresh_priority("viewer joined", &context);
            return Some(socket);
        }
        // The newcomer is never in its own number: a native pane would flip to
        // shared on its own reflection.
        socket.send(&json!({ "type": "viewers", "count": self.viewer_count_except(&context, Some(socket.n)) }));
        self.publish(&mut state, &context, Some(socket.n));
        if let Some(replay) = self.browser().and_then(|b| b.nav_replay(&context)) {
            socket.send(&replay);
        }
        // The frames a viewer sends while its native host is coming back are held.
        self.wait_for_host(&mut state, &socket);
        let waiting = socket.clone();
        let timer = timer::after(&hub, SCREENCAST_START_GRACE, move |hub, state| hub.deferred_start(state, &waiting));
        state.starting.insert(socket.n, timer);
        drop(state);
        self.refresh_priority("viewer joined", &context);
        Some(socket)
    }

    fn deferred_start(&self, state: &mut State, socket: &Arc<Socket>) {
        state.starting.remove(&socket.n);
        // `?executor=1` says at open that this socket never views frames.
        if socket.cancelled.load(Ordering::SeqCst) || socket.info.expects_executor || state.waits.is_waiting(socket.n) {
            return;
        }
        // A native pane hosts it: a screencast would launch the Chromium it replaces.
        if state.mirror.is_hosting(&socket.info.context) {
            self.attach_if_idle(state, socket);
            return;
        }
        if !socket.stream_active.load(Ordering::SeqCst) || socket.cast_started.load(Ordering::SeqCst) {
            return;
        }
        self.start_cast(socket);
    }

    fn start_cast(&self, socket: &Socket) {
        socket.cast_started.store(true, Ordering::SeqCst);
        if let Some(cast) = lock(&socket.cast).as_ref() {
            let _ = cast.send(Cast::Start);
        }
    }

    /// `ws.data._browserSetStream`.
    fn set_stream(&self, state: &mut State, socket: &Socket, active: bool) {
        if socket.cancelled.load(Ordering::SeqCst) {
            return;
        }
        let waiting = state.waits.is_waiting(socket.n);
        if active == socket.stream_active.load(Ordering::SeqCst) {
            if active && !waiting && !socket.cast_started.load(Ordering::SeqCst) {
                self.start_cast(socket);
            }
            return;
        }
        if active && waiting {
            socket.stream_active.store(true, Ordering::SeqCst);
            return;
        }
        if active && state.mirror.is_hosting(&socket.info.context) {
            return;
        }
        socket.stream_active.store(active, Ordering::SeqCst);
        if active {
            self.start_cast(socket);
        } else if let Some(cast) = lock(&socket.cast).as_ref() {
            let _ = cast.send(Cast::Stop);
        }
    }

    /// `ws.data._browserCleanup`, once: the sender is taken. The receiver fires
    /// when the screencast of this socket has stopped.
    fn cleanup(&self, state: &mut State, socket: &Socket) -> Option<oneshot::Receiver<()>> {
        let cast = lock(&socket.cast).take()?;
        socket.cancelled.store(true, Ordering::SeqCst);
        state.waits.cancel(socket.n);
        if let Some(timer) = state.starting.remove(&socket.n) {
            timer.cancel();
        }
        let (done, stopped) = oneshot::channel();
        let _ = cast.send(Cast::Close(done));
        Some(stopped)
    }

    /// One viewer's screencast: starts and stops happen one after the other, so
    /// a stop can never lose against a start still launching the browser.
    fn run_cast(self: &Arc<Self>, socket: &Arc<Socket>, mut commands: mpsc::UnboundedReceiver<Cast>) {
        let (hub, weak, context) = (self.me.clone(), Arc::downgrade(socket), socket.info.context.clone());
        tokio::spawn(async move {
            let mut running: Option<(u64, tokio::task::JoinHandle<()>)> = None;
            loop {
                let command = commands.recv().await;
                let Some(browser) = hub.upgrade().and_then(|h| h.browser()) else { return };
                match command {
                    Some(Cast::Start) => {
                        let Some(socket) = weak.upgrade() else { continue };
                        if running.as_ref().is_some_and(|(_, forward)| !forward.is_finished()) {
                            continue;
                        }
                        match browser.start_screencast(&context).await {
                            Ok(cast) => running = Some((cast.viewer, forward(Arc::downgrade(&socket), cast.frames))),
                            Err(error) => {
                                eprintln!("[WS][browser] startScreencast failed for {context}: {error}");
                                socket.send(&json!({ "type": "error", "message": format!("Screencast start failed: {error}") }));
                            }
                        }
                    }
                    other => {
                        if let Some((viewer, forward)) = running.take() {
                            forward.abort();
                            browser.stop_screencast(&context, viewer).await;
                        }
                        match other {
                            Some(Cast::Stop) => {}
                            Some(Cast::Close(done)) => {
                                let _ = done.send(());
                                return;
                            }
                            _ => return,
                        }
                    }
                }
            }
        });
    }

    /// Input and resizes of one socket reach the page in the order they came.
    fn run_jobs(self: &Arc<Self>, socket: &Arc<Socket>, mut jobs: mpsc::UnboundedReceiver<Job>) {
        let (hub, weak, context) = (self.me.clone(), Arc::downgrade(socket), socket.info.context.clone());
        tokio::spawn(async move {
            while let Some(job) = jobs.recv().await {
                let Some(browser) = hub.upgrade().and_then(|h| h.browser()) else { return };
                match job {
                    Job::Input { action, payload } => {
                        if let Err(error) = browser.dispatch_input(&context, &action, payload).await {
                            eprintln!("[WS][browser] dispatchInput failed for {context}: {error}");
                        } else if action == "click" {
                            // Who has the focus now, for the keyboard of the one who tapped.
                            if let Some(socket) = weak.upgrade() {
                                answer_focus(browser.as_ref(), &socket).await;
                            }
                        }
                    }
                    Job::Resize { width, height, device_scale_factor } => {
                        if let Err(error) = browser.resize(&context, width, height, device_scale_factor).await {
                            eprintln!("[WS][browser] resize failed for {context}: {error}");
                        }
                    }
                }
            }
        });
    }

    /// Ask that device's panes for their size: a pane never repeats one it sent.
    fn ask_viewport(&self, context: &str, device: &str) {
        for socket in self.sockets(context) {
            if socket.is_open() && socket.device() == device {
                socket.send(&json!({ "type": "viewport_request" }));
            }
        }
    }

    pub fn close(&self, socket: &Arc<Socket>, code: u16) {
        socket.open.store(false, Ordering::SeqCst);
        let context = socket.info.context.clone();
        eprintln!("[WS][browser] Close: {} -> ctx {context}", socket.id);
        let mut state = lock(&self.state);
        // The viewport goes back to the oldest pane left.
        let heir = state.arbiter.note_disconnect(&context, &claimant_of(&socket.viewport_socket()));
        if self.remove(socket) {
            state.published.remove(&context);
        } else {
            self.publish(&mut state, &context, None);
        }
        if let Some(heir) = heir {
            self.ask_viewport(&context, &heir);
        }
        if socket.is_mirror() && !self.sockets(&context).iter().any(|s| s.is_mirror()) {
            self.set_dom_emit(&context, false);
        }
        self.mirror_closed(&mut state, socket);
        state.liveness.unregister(socket.n);
        // 1006: the socket broke without a close frame, the pane will knock again.
        if code == 1006 {
            self.delegates.drop_pane(&context, Some(socket.n));
        } else {
            self.delegates.unregister(&context, Some(socket.n));
        }
        if let Some(bridge) = &self.bridge {
            for peer in lock(&socket.webrtc_peers).drain() {
                bridge.close(&peer);
            }
        }
        self.cleanup(&mut state, socket);
        drop(state);
        self.refresh_priority("viewer left", &context);
    }

    /// True when the context has no socket left.
    fn remove(&self, socket: &Socket) -> bool {
        let mut clients = lock(&self.clients);
        let Some(set) = clients.get_mut(&socket.info.context) else { return true };
        set.retain(|s| s.n != socket.n);
        let empty = set.is_empty();
        if empty {
            clients.remove(&socket.info.context);
        }
        empty
    }

    /// Puts every viewer of a rebuilt context on its new page: a mirror asks for
    /// a fresh snapshot, a pixel viewer gets its stream again.
    pub fn reattach_viewers(&self, context: &str) {
        for socket in self.sockets(context) {
            if socket.is_native_delegate() {
                continue;
            }
            if socket.is_mirror() {
                self.enable_chromium_dom(&socket);
                continue;
            }
            let streaming = !socket.cancelled.load(Ordering::SeqCst) && socket.stream_active.load(Ordering::SeqCst) && socket.cast_started.load(Ordering::SeqCst);
            if let Some(cast) = lock(&socket.cast).as_ref().filter(|_| streaming) {
                // The old stream died with its page.
                let _ = cast.send(Cast::Stop);
                let _ = cast.send(Cast::Start);
            }
            socket.send(&json!({ "type": "render_mode", "mode": "video", "restart": true }));
        }
    }

    fn set_dom_emit(&self, context: &str, on: bool) {
        let (Some(browser), context) = (self.browser(), context.to_owned()) else { return };
        tokio::spawn(async move { browser.set_dom_emit(&context, on).await });
    }

    // ── Heartbeat ──

    /// The protocol ping, and the reaping of whoever stopped answering: a
    /// half-open socket may never close on its own.
    pub fn start_heartbeat(&self) {
        if self.heartbeat.swap(true, Ordering::SeqCst) {
            return;
        }
        let me = self.me.clone();
        let mut tick = tokio::time::interval_at(Instant::now() + HEARTBEAT_INTERVAL, HEARTBEAT_INTERVAL);
        tokio::spawn(async move {
            loop {
                tick.tick().await;
                let Some(hub) = me.upgrade() else { return };
                hub.beat();
            }
        });
    }

    fn beat(&self) {
        let contexts: Vec<String> = lock(&self.clients).keys().cloned().collect();
        let mut state = lock(&self.state);
        for context in contexts {
            for socket in self.sockets(&context) {
                let silent = socket.silent_for();
                if silent <= HEARTBEAT_TIMEOUT {
                    if socket.is_open() {
                        let _ = socket.tx.send(Out::Ping);
                    }
                    continue;
                }
                eprintln!("[WS][browser] Reaping stale browser client for ctx {context} (no pong for {}s)", silent.as_secs_f64().round());
                self.delegates.drop_pane(&context, Some(socket.n));
                state.liveness.unregister(socket.n);
                self.cleanup(&mut state, &socket);
                self.remove(&socket);
                self.mirror_closed(&mut state, &socket);
                socket.close(1001, "Connection timeout");
            }
            if self.sockets(&context).is_empty() {
                state.published.remove(&context);
            } else {
                self.publish(&mut state, &context, None);
            }
        }
    }

    /// Before the server creates a context, the live native pane's cookies join it.
    pub async fn before_context(&self, context: &str) {
        match handoff::seed_shared_from_native(&self.delegates, &self.store, context).await {
            Handoff::Done { cookies, origins } => {
                eprintln!("[BrowserService] native pane cookies passed to the shared session {context} ({cookies} cookies, {origins} origins)")
            }
            Handoff::Skipped("no-native-pane", _) => {}
            Handoff::Skipped(why, error) => eprintln!("[BrowserService] native -> shared cookie handoff skipped for {context}: {why} {}", error.unwrap_or_default()),
        }
    }
}

/// `focus_field`, to the asking socket only.
async fn answer_focus(browser: &dyn PaneBrowser, socket: &Socket) {
    let mut message = json!({ "type": "focus_field" });
    if let Some(field) = browser.focused_field(&socket.info.context).await.filter(|f| !f.is_null()) {
        message["field"] = field;
    }
    socket.send(&message);
}

/// Frames of the shared screencast to one viewer: dropped, never queued, on a slow link.
fn forward(socket: Weak<Socket>, mut frames: mpsc::Receiver<crate::Frame>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        while let Some(frame) = frames.recv().await {
            let Some(socket) = socket.upgrade() else { return };
            if !socket.is_open() || socket.buffered.load(Ordering::SeqCst) > FRAME_BACKLOG_BYTES {
                continue;
            }
            socket.send(&json!({ "type": "frame", "data": &*frame.data, "metadata": frame.metadata }));
        }
    })
}

/// The native panes as the `/api/browsers` routes see them.
#[async_trait::async_trait]
impl NativePanes for PaneHub {
    fn viewer_count(&self, id: &str) -> u64 {
        self.viewer_count_except(id, None) as u64
    }
    fn is_hosting(&self, id: &str) -> bool {
        lock(&self.state).mirror.is_hosting(id)
    }
    fn hosted_page(&self, id: &str) -> Option<Value> {
        lock(&self.state).mirror.page(id)
    }
    fn host_command(&self, id: &str, frame: Value) {
        lock(&self.state).mirror.command(id, frame);
    }
    fn is_delegated(&self, id: &str) -> bool {
        self.delegates.is_delegated(id)
    }
    async fn delegate_op(&self, id: &str, tool: &str, args: Value) -> Result<Value, String> {
        Ok(self.delegates.delegate_op(id, tool, args).await)
    }
}
