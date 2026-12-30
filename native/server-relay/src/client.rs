//! `creaRelayClient` of `server/services/relay-client.ts`: the machine that
//! dials out to the relay, keeps the thread alive and serves what arrives.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};
use tokio::time::{sleep, Instant};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message as Frame;

use crate::dial::Addresses;
use crate::identity::{create_host_proof, KeyError, HOST_PROOF_HEADER};
use crate::js;
use crate::local::{close, Tunnel};
use crate::protocol::{self, Message, Role, BAD_MESSAGE_CLOSE, PING_FRAME};
use crate::proxy::{Local, LocalEvent, Log, ProxyOptions, ProxyTube, TaskId};
use crate::ws::WsClose;
use crate::{crypto, proxy};

#[derive(Debug, Clone)]
pub struct ShareLink {
    pub share_ref: String,
    pub key: String,
    /// `"task"` or `"topic"`.
    pub resource_type: String,
    pub resource_id: String,
    pub expires_at: i64,
    pub revoked_at: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct Reply {
    pub status: u16,
    pub body: Value,
}

pub type ServeFuture<'a> = Pin<Box<dyn Future<Output = Option<Reply>> + Send + 'a>>;

/// What the client needs from the database of the server.
pub trait ShareStore: Send + Sync + 'static {
    /// The link, if it exists. Expiry and revocation are checked by the client.
    fn find_link(&self, share_ref: &str) -> Option<ShareLink>;
    /// The content to serve. `None` when it failed: nothing is answered.
    fn serve<'a>(&'a self, link: &'a ShareLink) -> ServeFuture<'a>;
    /// Records an opening.
    fn mark_opened(&self, share_ref: &str);
    /// Active share references declared to the relay, without their keys.
    fn active_share_refs(&self) -> Vec<String> {
        Vec::new()
    }
}

/// What is written on a thread.
#[derive(Debug, Clone, PartialEq)]
pub enum Outgoing {
    Text(String),
    Close(Option<(u16, String)>),
}

/// What a thread reports.
#[derive(Debug, Clone, PartialEq)]
pub enum Incoming {
    Open,
    Text(String),
    /// The thread is over, whoever ended it.
    Closed,
}

/// One connection towards the relay.
pub struct Thread {
    pub outgoing: mpsc::UnboundedSender<Outgoing>,
    pub incoming: mpsc::UnboundedReceiver<Incoming>,
}

/// How a thread is opened. [`WebSocketDialer`] outside of tests.
pub trait Dialer: Send + 'static {
    fn dial(&mut self, url: String, proof: String) -> Thread;
}

#[derive(Clone, Default)]
pub struct WebSocketDialer {
    addresses: Addresses,
}

impl WebSocketDialer {
    /// Dials these addresses in this order, whatever the name in the URL says.
    #[doc(hidden)]
    pub fn resolving_to(addrs: Vec<std::net::SocketAddr>) -> Self {
        let mut dialer = Self::default();
        dialer.addresses.fixed = Some(addrs);
        dialer
    }
}

impl Dialer for WebSocketDialer {
    fn dial(&mut self, url: String, proof: String) -> Thread {
        let (outgoing, mut commands) = mpsc::unbounded_channel();
        let (events, incoming) = mpsc::unbounded_channel();
        let addresses = self.addresses.clone();
        tokio::spawn(async move {
            let connect = async {
                let mut request = url.into_client_request().ok()?;
                request.headers_mut().insert(HOST_PROOF_HEADER, proof.parse().ok()?);
                addresses.open(request).await
            };
            tokio::pin!(connect);
            let connected = tokio::select! {
                c = &mut connect => c,
                // Closed or dropped during the handshake.
                _ = commands.recv() => None,
            };
            let Some(mut ws) = connected else {
                let _ = events.send(Incoming::Closed);
                return;
            };
            let _ = events.send(Incoming::Open);
            loop {
                tokio::select! {
                    command = commands.recv() => match command {
                        Some(Outgoing::Text(t)) => {
                            if ws.send(Frame::text(t)).await.is_err() {
                                break;
                            }
                        }
                        other => {
                            // Reported at once: a dead peer never completes the handshake.
                            let _ = events.send(Incoming::Closed);
                            let with = match other {
                                Some(Outgoing::Close(Some((code, reason)))) => Some(WsClose { code, reason }),
                                _ => None,
                            };
                            return close(ws, with).await;
                        }
                    },
                    message = ws.next() => match message {
                        Some(Ok(Frame::Text(t))) => {
                            let _ = events.send(Incoming::Text(t.as_str().to_owned()));
                        }
                        // `String(data)` of a binary message.
                        Some(Ok(Frame::Binary(b))) => {
                            let _ = events.send(Incoming::Text(String::from_utf8_lossy(&b).into_owned()));
                        }
                        Some(Ok(Frame::Close(_))) => {
                            let _ = ws.flush().await;
                            break;
                        }
                        Some(Ok(_)) => {}
                        Some(Err(_)) | None => break,
                    },
                }
            }
            let _ = events.send(Incoming::Closed);
        });
        Thread { outgoing, incoming }
    }
}

/// A confirmed thread that lived this many beats did work: when the far side
/// drops it, the next attempt starts from the shortest wait.
const STABLE_TICKS: u32 = 5;

/// The waits of the client. The defaults are those of the Bun server.
#[derive(Debug, Clone)]
pub struct Timings {
    /// Waits between attempts: they grow and stop at the last.
    pub retry: Vec<Duration>,
    /// How long to wait for `ready` on a newly opened thread.
    pub confirm: Duration,
    /// The heartbeat is counted in beats that actually ran, not in seconds, so
    /// its deadline stretches on a loaded machine.
    pub tick: Duration,
    pub ping_every_ticks: u32,
    pub pong_deadline_ticks: u32,
}

impl Default for Timings {
    fn default() -> Self {
        let ms = Duration::from_millis;
        Timings {
            retry: vec![ms(1_000), ms(2_000), ms(5_000), ms(15_000), ms(60_000)],
            confirm: ms(10_000),
            tick: ms(1_000),
            ping_every_ticks: 20,
            pong_deadline_ticks: 10,
        }
    }
}

#[derive(Clone)]
pub struct ClientOptions {
    /// The relay URL without path. `None`: off, and nothing happens.
    pub base_url: Option<String>,
    pub relay_id: String,
    /// The private key that signs the host proof.
    pub secret: String,
    /// The tunnel port, its TLS flag and the limits of the proxy.
    pub proxy: ProxyOptions,
    pub timings: Timings,
    /// Milliseconds since the epoch.
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub log: Log,
}

impl ClientOptions {
    pub fn new(base_url: Option<String>, relay_id: String, secret: String) -> Self {
        ClientOptions {
            base_url,
            relay_id,
            secret,
            proxy: ProxyOptions::default(),
            timings: Timings::default(),
            now: Arc::new(|| i64::try_from(crate::config::now_ms()).unwrap_or(i64::MAX)),
            log: Arc::new(|_| {}),
        }
    }
}

#[derive(Debug)]
pub enum ClientError {
    Key(KeyError),
    Http(reqwest::Error),
    /// The client task is gone.
    Stopped,
}

impl std::fmt::Display for ClientError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ClientError::Key(e) => e.fmt(f),
            ClientError::Http(e) => e.fmt(f),
            ClientError::Stopped => f.write_str("the relay client is gone"),
        }
    }
}

impl std::error::Error for ClientError {}

/// What the client is holding, for tests and diagnostics.
#[derive(Debug, Default, Clone)]
pub struct Snapshot {
    pub sessions: usize,
    pub sockets: Vec<(String, usize)>,
    pub roles: Vec<(String, Role)>,
}

enum Command {
    Start,
    Stop(oneshot::Sender<()>),
    Inspect(Vec<String>, oneshot::Sender<Snapshot>),
}

/// A handle to the client. Dropping it stops the client.
pub struct RelayClient {
    commands: mpsc::UnboundedSender<Command>,
    connected: Arc<AtomicBool>,
}

impl RelayClient {
    /// Builds the client with the real transport and the real tunnel side.
    /// Needs a Tokio runtime. Nothing is dialled until [`RelayClient::start`].
    pub fn new(options: ClientOptions, store: Arc<dyn ShareStore>) -> Result<Self, ClientError> {
        let (events, local_events) = mpsc::unbounded_channel();
        // Self signed certificate of the loopback listener: see `Tunnel::new`.
        let tunnel = Tunnel::new(events, options.proxy.tunnel_tls).map_err(ClientError::Http)?;
        Self::with_transport(options, store, WebSocketDialer::default(), tunnel, local_events)
    }

    /// The same with both ends injected.
    pub fn with_transport<D: Dialer, L: Local + 'static>(
        options: ClientOptions,
        store: Arc<dyn ShareStore>,
        dialer: D,
        local: L,
        local_events: mpsc::UnboundedReceiver<(TaskId, LocalEvent)>,
    ) -> Result<Self, ClientError> {
        // Checked here, so a broken key is an error and not a silent retry loop.
        if options.base_url.is_some() {
            create_host_proof(&options.secret, &options.relay_id, 0).map_err(ClientError::Key)?;
        }
        let (commands, inbox) = mpsc::unbounded_channel();
        let (frames, outbox) = mpsc::unbounded_channel();
        let (inbound, incoming) = mpsc::unbounded_channel();
        let (served, replies) = mpsc::unbounded_channel();
        let connected = Arc::new(AtomicBool::new(false));
        let send = move |sid: &str, payload: String| {
            let _ = frames.send((sid.to_owned(), payload));
        };
        let proxy = proxy::ProxyTube::new(options.proxy.clone(), local, send, options.log.clone());
        let actor = Actor {
            options,
            store,
            dialer,
            proxy,
            outbox,
            inbound,
            served,
            connected: connected.clone(),
            thread: None,
            stale: Vec::new(),
            generation: 0,
            open: false,
            confirmed: false,
            stopped: false,
            attempt: 0,
            retry_at: None,
            confirm_at: None,
            beat_at: None,
            beats: 0,
            asking: false,
            age: 0,
            silent: false,
            sent_share_refs: None,
        };
        tokio::spawn(actor.run(inbox, incoming, local_events, replies));
        Ok(RelayClient { commands, connected })
    }

    pub fn start(&self) -> Result<(), ClientError> {
        self.commands.send(Command::Start).map_err(|_| ClientError::Stopped)
    }

    /// Closes the thread and everything on it. Local work is not touched.
    pub async fn stop(&self) {
        let (done, wait) = oneshot::channel();
        if self.commands.send(Command::Stop(done)).is_ok() {
            let _ = wait.await;
        }
    }

    /// Attached for real: the thread is open and the relay confirmed it.
    pub fn connected(&self) -> bool {
        self.connected.load(Ordering::SeqCst)
    }

    pub async fn snapshot(&self, sids: &[&str]) -> Snapshot {
        let (done, wait) = oneshot::channel();
        let sids = sids.iter().map(|s| (*s).to_owned()).collect();
        let _ = self.commands.send(Command::Inspect(sids, done));
        wait.await.unwrap_or_default()
    }
}

struct Served {
    generation: u64,
    to: String,
    payload: String,
}

struct Actor<D: Dialer, L: Local> {
    options: ClientOptions,
    store: Arc<dyn ShareStore>,
    dialer: D,
    proxy: ProxyTube<L>,
    outbox: mpsc::UnboundedReceiver<(String, String)>,
    inbound: mpsc::UnboundedSender<(u64, Incoming)>,
    served: mpsc::UnboundedSender<Served>,
    connected: Arc<AtomicBool>,
    /// The current thread; `generation` names it.
    thread: Option<mpsc::UnboundedSender<Outgoing>>,
    /// Bun parity (defect): `start` twice leaves the older thread open.
    stale: Vec<mpsc::UnboundedSender<Outgoing>>,
    generation: u64,
    open: bool,
    confirmed: bool,
    stopped: bool,
    attempt: usize,
    retry_at: Option<Instant>,
    confirm_at: Option<Instant>,
    beat_at: Option<Instant>,
    beats: u32,
    asking: bool,
    /// Beats lived by the current thread since its confirmation.
    age: u32,
    /// This side is closing the thread because the beat went unanswered.
    silent: bool,
    sent_share_refs: Option<String>,
}

async fn until(at: Option<Instant>) {
    match at {
        Some(at) => sleep(at.saturating_duration_since(Instant::now())).await,
        None => std::future::pending().await,
    }
}

impl<D: Dialer, L: Local> Actor<D, L> {
    async fn run(
        mut self,
        mut commands: mpsc::UnboundedReceiver<Command>,
        mut incoming: mpsc::UnboundedReceiver<(u64, Incoming)>,
        mut local: mpsc::UnboundedReceiver<(TaskId, LocalEvent)>,
        mut replies: mpsc::UnboundedReceiver<Served>,
    ) {
        loop {
            tokio::select! {
                command = commands.recv() => match command {
                    Some(Command::Start) => {
                        self.stopped = false;
                        self.connect();
                    }
                    Some(Command::Stop(done)) => {
                        self.stop();
                        self.flush();
                        let _ = done.send(());
                    }
                    Some(Command::Inspect(sids, done)) => {
                        let _ = done.send(Snapshot {
                            sessions: self.proxy.sessions_open(),
                            sockets: sids.iter().map(|s| (s.clone(), self.proxy.socket_count(s))).collect(),
                            roles: sids.iter().filter_map(|s| Some((s.clone(), self.proxy.role(s)?))).collect(),
                        });
                    }
                    None => {
                        self.stop();
                        return;
                    }
                },
                Some((generation, event)) = incoming.recv() => {
                    // Only the current thread owns the state of the client.
                    if generation == self.generation {
                        self.incoming(event);
                    }
                }
                Some((id, event)) = local.recv() => self.proxy.local_event(id, event),
                Some(reply) = replies.recv() => {
                    if reply.generation == self.generation {
                        self.write(Message::ToGuest { to: reply.to, payload: reply.payload }.to_json());
                    }
                }
                () = until(self.retry_at) => {
                    self.retry_at = None;
                    self.connect();
                }
                () = until(self.confirm_at) => {
                    self.confirm_at = None;
                    if !self.confirmed {
                        (self.options.log)("[relay] no confirmation from the meeting point: reconnecting");
                        self.close_thread(None);
                    }
                }
                () = until(self.beat_at) => self.tick(),
            }
            self.flush();
            self.connected.store(self.open && self.confirmed && self.thread.is_some(), Ordering::SeqCst);
        }
    }

    /// Frames of the proxy onto the thread.
    fn flush(&mut self) {
        while let Ok((to, payload)) = self.outbox.try_recv() {
            self.write(Message::ToGuest { to, payload }.to_json());
        }
    }

    fn write(&self, text: String) {
        if let Some(thread) = &self.thread {
            let _ = thread.send(Outgoing::Text(text));
        }
    }

    fn close_thread(&mut self, with: Option<(u16, String)>) {
        // The thread answers with `Closed`, which is what reconnects.
        self.open = false;
        if let Some(thread) = &self.thread {
            let _ = thread.send(Outgoing::Close(with));
        }
    }

    fn connect(&mut self) {
        if self.stopped {
            return;
        }
        let Some(base) = self.options.base_url.as_deref().filter(|b| !b.is_empty()) else { return };
        let base = base.strip_prefix("http").map_or_else(|| base.to_owned(), |rest| format!("ws{rest}"));
        let url = format!("{base}/agent/{}", encode_component(&self.options.relay_id));
        // The private key stays here; the signed proof expires after a minute.
        let Ok(proof) = create_host_proof(&self.options.secret, &self.options.relay_id, (self.options.now)()) else {
            (self.options.log)("[relay] the private key cannot sign");
            return;
        };
        self.generation += 1;
        let generation = self.generation;
        let mut thread = self.dialer.dial(url, proof);
        if let Some(old) = self.thread.replace(thread.outgoing) {
            self.stale.push(old);
        }
        self.open = false;
        let inbound = self.inbound.clone();
        tokio::spawn(async move {
            while let Some(event) = thread.incoming.recv().await {
                if inbound.send((generation, event)).is_err() {
                    break;
                }
            }
        });
    }

    fn stop_heartbeat(&mut self) {
        self.beat_at = None;
        self.beats = 0;
        self.asking = false;
    }

    fn stop(&mut self) {
        self.stopped = true;
        self.retry_at = None;
        self.confirm_at = None;
        self.stop_heartbeat();
        self.proxy.close_all();
        self.close_thread(None);
        self.thread = None;
        self.generation += 1;
        self.connected.store(false, Ordering::SeqCst);
    }

    fn incoming(&mut self, event: Incoming) {
        match event {
            Incoming::Open => {
                self.open = true;
                // The backoff is not reset here, nor on `ready`: a replaced
                // meeting point does both and then goes silent.
                self.confirmed = false;
                self.sent_share_refs = None;
                self.confirm_at = Some(Instant::now() + self.options.timings.confirm);
                let id = self.options.relay_id.clone();
                // An announcement, not a credential: the secret never travels.
                self.write(Message::Hello { installation_id: id.clone(), token: id }.to_json());
            }
            Incoming::Text(text) => {
                // Proof of life: any frame on this thread is one, and an answer
                // to a beat resets the backoff.
                if self.asking {
                    self.asking = false;
                    self.beats = 0;
                    self.attempt = 0;
                }
                match js::parse(&text).as_ref().and_then(protocol::read_message) {
                    Some(m) => self.handle(m),
                    None => self.close_thread(Some((BAD_MESSAGE_CLOSE, "invalid relay message".into()))),
                }
            }
            Incoming::Closed => {
                self.thread = None;
                self.open = false;
                self.confirm_at = None;
                self.stop_heartbeat();
                // A drop can come before the first question (20 beats in).
                // Without this the waits climb past what the meeting point
                // holds a request for. Not for a thread closed for silence.
                if self.confirmed && !self.silent && self.age >= STABLE_TICKS {
                    self.attempt = 0;
                }
                self.confirmed = false;
                // Guest sessions lived on this thread.
                self.proxy.close_all();
                // What `close_all` queued belongs to a thread that is gone.
                while self.outbox.try_recv().is_ok() {}
                if self.stopped {
                    return;
                }
                let waits = &self.options.timings.retry;
                let wait = waits.get(self.attempt).or(waits.last()).copied().unwrap_or(Duration::from_secs(60));
                self.attempt += 1;
                self.retry_at = Some(Instant::now() + wait);
            }
        }
    }

    fn send_share_refs(&mut self) {
        let mut refs = self.store.active_share_refs();
        refs.truncate(500);
        let message = Message::ShareRefs { refs }.to_json();
        if self.sent_share_refs.as_ref() == Some(&message) {
            return;
        }
        self.write(message.clone());
        self.sent_share_refs = Some(message);
    }

    fn tick(&mut self) {
        let t = &self.options.timings;
        let (tick, every, deadline) = (t.tick, t.ping_every_ticks, t.pong_deadline_ticks);
        self.beat_at = None;
        self.beats += 1;
        self.age += 1;
        if self.asking {
            if self.beats >= deadline {
                (self.options.log)("[relay] heartbeat unanswered: reconnecting");
                self.silent = true;
                self.close_thread(None);
                return;
            }
        } else if self.beats >= every {
            self.beats = 0;
            self.asking = true;
            self.send_share_refs();
            self.write(PING_FRAME.to_owned());
        }
        self.beat_at = Some(Instant::now() + tick);
    }

    fn handle(&mut self, m: Message) {
        match m {
            Message::Ready { .. } => {
                if !self.confirmed {
                    self.confirmed = true;
                    self.age = 0;
                    self.silent = false;
                    let base = self.options.base_url.as_deref().unwrap_or_default();
                    (self.options.log)(&format!("[relay] connected to {base}"));
                }
                self.sent_share_refs = None;
                self.send_share_refs();
                self.stop_heartbeat();
                self.beat_at = Some(Instant::now() + self.options.timings.tick);
            }
            Message::GuestJoined { session_id, role } => {
                self.proxy.guest_joined(&session_id, role.unwrap_or(Role::Guest));
            }
            Message::GuestLeft { session_id, .. } => self.proxy.guest_left(&session_id),
            Message::ToGuest { to, payload } => match protocol::read_frame_payload(&payload) {
                Some(frame) => self.proxy.receive_frame(&to, &frame),
                None => self.serve_link(to, &payload),
            },
            _ => {}
        }
    }

    /// A share link: one capability on one resource. Every way of failing gets
    /// the same refusal.
    fn serve_link(&mut self, to: String, payload: &str) {
        let Some(p) = js::parse(payload) else { return };
        let field = |k: &str| p.get(k).and_then(Value::as_str).unwrap_or_default().to_owned();
        let (share_ref, envelope) = (field("ref"), field("b"));
        if share_ref.is_empty() || envelope.is_empty() {
            return;
        }
        let (store, served, generation) = (self.store.clone(), self.served.clone(), self.generation);
        let now = (self.options.now)();
        tokio::spawn(async move {
            if let Some(payload) = answer_link(store.as_ref(), now, &share_ref, &envelope).await {
                let _ = served.send(Served { generation, to, payload });
            }
        });
    }
}

/// The payload answering a link envelope, or `None` when nothing is sent.
pub async fn answer_link(store: &dyn ShareStore, now: i64, share_ref: &str, envelope: &str) -> Option<String> {
    let refused = || Some(json!({"status": 404, "body": {"error": "non disponibile"}}).to_string());
    let Some(link) = store.find_link(share_ref) else { return refused() };
    if link.revoked_at.is_some() || link.expires_at <= now {
        return refused();
    }
    let Some(plain) = crypto::open(&link.key, envelope) else { return refused() };
    if js::parse(&plain).as_ref().and_then(|r| r.get("t")).and_then(Value::as_str) != Some("fetch") {
        return refused();
    }
    store.mark_opened(share_ref);
    let reply = store.serve(&link).await?;
    // Sealed, so the relay does not learn whether the link was good.
    crypto::seal(&link.key, &json!({"status": reply.status, "body": reply.body}).to_string())
}

fn encode_component(s: &str) -> String {
    s.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}
