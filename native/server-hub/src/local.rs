//! The app sockets of the server without Bun: who is connected, what a window is
//! told when it connects, what it may send and who receives each frame.
//!
//! Sources: `server/routes/ws-open.ts`, the app branch of `ws-message.ts`,
//! `ws-close.ts`, the fan-outs of `server/utils.ts` (their choice of recipients
//! is `topics_server_chat_around::utils::fanout`) and the guest rules of
//! `server/lib/grants.ts` and `socket-principals.ts`.
//!
//! What the hub does not know by itself comes through [`World`].

use std::cell::RefCell;
use std::collections::{BTreeMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use serde_json::{json, Map, Value};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::mpsc;
use topics_server_chat_around::ports::FanoutPorts;
use topics_server_chat_around::utils::fanout::{self, Client, Delivery};
use topics_server_core::js;

use crate::inbound::{self, Action};
use crate::presence::{self, Window};
use crate::transport::{self, Control, Controls, Outbox, Queue, BACKPRESSURE};
use crate::wire;

/// `SERVER_PROTOCOL_VERSION` and `SERVER_CAPABILITIES` of `server/ws-capabilities.ts`.
const PROTOCOL_VERSION: u8 = 1;
const CAPABILITIES: [&str; 6] = ["ws-validation-v1", "browser-ws-v1", "tool-detail-v1", "chat-fast-mode", "ask-user-tool", "stream-catchup-v1"];

/// `MIN_COMPRESS_BYTES` of `server/lib/compress-json.ts`.
const MIN_COMPRESS_BYTES: usize = 1400;

/// `GUEST_SAFE_FRAMES` of `server/lib/grants.ts`.
const GUEST_SAFE_FRAMES: [&str; 13] = [
    "task:created", "task:updated", "task:deleted", "task:review-ready", "task:parked",
    "stream:start", "stream:content_chunk", "stream:end", "stream:alive", "stream:action", "stream:catchup",
    "message", "message:new",
];

/// `GUEST_HANDSHAKE_FRAMES`: they carry nothing of anybody.
const GUEST_HANDSHAKE_FRAMES: [&str; 3] = ["connected", "welcome", "ui:bundle-rev"];

/// The types of class `topic` in `OUTBOUND_FRAME_CLASSES` (`shared/ws-outbound.ts`):
/// they reach only the windows holding that topic.
const TOPIC_FRAMES: [&str; 29] = [
    "command-run:updated", "drag:accepted", "drag:end", "drag:start", "message", "message:media",
    "stream:alive", "stream:catchup", "stream:command-answer", "stream:compaction", "stream:content_chunk",
    "stream:context", "stream:error", "stream:resumed", "stream:retry", "stream:slow", "stream:thinking_chunk",
    "stream:thinking_end", "stream:thinking_start", "stream:tool_call", "stream:tool_detail",
    "stream:tool_permission_required", "stream:tool_permission_resolved", "stream:tool_result",
    "stream:tool_update", "stream:tool_usage", "stream:tool_user_input_required", "stream:usage", "typing",
];

/// One subject a grant can name: `device`, `person` or `org`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Grantee {
    pub kind: String,
    pub id: String,
}

#[derive(Debug, Clone, Default)]
pub struct Principals {
    pub list: Vec<Grantee>,
    /// Sees only what was granted.
    pub confined: bool,
    /// `principals_rev` when they were resolved.
    pub rev: f64,
}

/// Who is on a socket.
#[derive(Debug, Clone, Default)]
pub struct Visitor {
    pub id: String,
    /// `None` for this computer.
    pub device_id: Option<String>,
    pub principals: Option<Principals>,
}

impl Visitor {
    fn device(&self) -> Option<&str> {
        self.device_id.as_deref().filter(|d| !d.is_empty())
    }

    /// `isGuestSocketData`: a paired device not known to be unconfined.
    pub fn is_guest(&self) -> bool {
        self.device().is_some() && self.principals.as_ref().is_none_or(|p| p.confined)
    }
}

/// What the access gate and the upgrade request say about a new socket.
#[derive(Debug, Clone, Default)]
pub struct Admission {
    pub device_id: Option<String>,
    pub principals: Option<Principals>,
    /// The peer is not this computer: frames are worth compressing.
    pub remote: bool,
    /// The peer fails compressed fragmented messages ([`inflates_fragments_badly`]).
    pub webkit: bool,
    /// The extension was negotiated.
    pub deflate: bool,
}

/// `inflatesFragmentsBadly` of `server/lib/ws-compression.ts`.
pub fn inflates_fragments_badly(user_agent: &str) -> bool {
    let word = |name: &str| user_agent.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).any(|w| w == name);
    let versioned = |name: &str| {
        user_agent.match_indices(name).any(|(at, _)| {
            let before = user_agent[..at].chars().next_back();
            !before.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_') && user_agent[at + name.len()..].starts_with('/')
        })
    };
    if word("iPhone") || word("iPad") || word("iPod") {
        return true;
    }
    user_agent.contains("AppleWebKit/") && !["Chrome", "Chromium", "HeadlessChrome"].iter().any(|n| versioned(n))
}

/// One broadcast as a window hears it, by the device behind the window.
pub type OwnFrame<'a> = Box<dyn FnMut(Option<&str>) -> Value + Send + 'a>;

/// What the hub asks to the rest of the server. No method may call the hub back:
/// some are asked while its sockets are locked.
pub trait World: Send + Sync + 'static {
    fn server_version(&self) -> String;

    // --- the greeting, in Bun's order; each list may be empty.
    /// Between `connected` and `welcome`: provider hold, frozen trees, memory, plan usage.
    fn banners(&self) -> Vec<Value>;
    /// The `ui:bundle-rev` of a development server.
    fn bundle_rev(&self) -> Option<String>;
    /// `attention:init`, `ui-state:init`, `providers:snapshot`.
    fn state(&self) -> Vec<Value>;
    /// The `stream:catchup` of every active stream whose topic is wanted.
    fn catchup(&self, wanted: &dyn Fn(Option<&str>) -> bool) -> Vec<Value>;
    /// `turn:snapshot` and the `stream:action` of every open turn.
    fn tail(&self) -> Vec<Value>;

    // --- the guest rules.
    fn principals_rev(&self) -> f64;
    /// Is the paired device no longer paired?
    fn is_revoked(&self, device_id: &str) -> bool;
    fn resolve_principals(&self, device_id: &str) -> Principals;
    fn has_grant(&self, principals: &[Grantee], resource_type: &str, resource_id: &str) -> bool;

    // --- the fan-outs.
    /// `ownFrame` of `broadcastToAll`: `None` when everybody hears the same frame.
    /// Same type as the frame; never asked for a guest. Asked with the sockets locked.
    fn own_frames(&self, _message: &Value) -> Option<OwnFrame<'_>> {
        None
    }
    fn topic_id_of_session(&self, session_key: &str) -> Option<String>;
    /// The topic of a frame with its server-owned marker; `None` leaves it.
    fn present_topic(&self, topic: &Value) -> Option<Value>;
    fn with_media_sizes(&self, message: Value) -> Value;
    fn observe_card_frame(&self, card: &Value);
    fn note_external_wait_frame(&self, message: &Value);
    /// Every `broadcast` and `broadcastToAll`: it may move a chat's close verdict. Never blocks.
    fn note_close_state_frame(&self, _message: &Value) {}
    /// The stream-action feed; the payload of a `stream:action` to send.
    fn observe_stream_action(&self, observation: &Value) -> Option<Value>;
    fn observer_of_device(&self, device_id: Option<&str>) -> Value;
    fn project_envelope(&self, observer: &Value, frame_type: &str, project: &Value) -> Value;
    fn sees_project(&self, observer: &Value, project: &Value) -> bool;

    // --- what the frames of a window feed.
    /// `focus`, as it came.
    fn set_focus(&self, socket_id: &str, frame: &Map<String, Value>, guest: bool);
    fn forget_socket(&self, socket_id: &str);
}

/// Asks again who a device is when the principals changed.
fn refresh(world: &dyn World, visitor: &mut Visitor, rev: f64) {
    let Some(device) = visitor.device() else { return };
    if visitor.principals.as_ref().is_some_and(|p| p.rev == rev) {
        return;
    }
    visitor.principals = Some(world.resolve_principals(device));
}

fn frame_type(message: &Value) -> &str {
    message["type"].as_str().unwrap_or_default()
}

fn may_read_topic(world: &dyn World, visitor: &Visitor, topic_id: &str) -> bool {
    !visitor.is_guest() || visitor.principals.as_ref().is_some_and(|p| world.has_grant(&p.list, "topic", topic_id))
}

/// `socketMayReceiveFrame`: the type first, then the resource the frame names.
fn may_receive(world: &dyn World, visitor: &Visitor, message: &Value) -> bool {
    if !visitor.is_guest() {
        return true;
    }
    if !GUEST_SAFE_FRAMES.contains(&frame_type(message)) {
        return false;
    }
    let named = |key: &str| message[key].as_str().filter(|id| !id.is_empty());
    // A task wins over a topic, as `frameResource` reads them.
    let resource = named("taskId").map(|id| ("task", id)).or_else(|| named("topicId").map(|id| ("topic", id)));
    match (resource, &visitor.principals) {
        (Some((kind, id)), Some(p)) => world.has_grant(&p.list, kind, id),
        _ => false,
    }
}

struct Socket {
    visitor: Visitor,
    remote: bool,
    webkit: bool,
    deflate: bool,
    closing: bool,
    focused: Option<String>,
    /// `None` until the first `subscribe`: such a window gets every delta.
    open_topics: Option<HashSet<String>>,
    window: Option<Window>,
    out: Outbox,
    control: mpsc::UnboundedSender<Control>,
    /// Frames that arrive while the greeting is being composed leave after it.
    held: Option<Vec<Bytes>>,
}

impl Socket {
    fn push(&mut self, frame: Bytes) {
        match &mut self.held {
            Some(held) => {
                if held.iter().map(Bytes::len).sum::<usize>() <= BACKPRESSURE {
                    held.push(frame);
                }
            }
            None => self.out.push(frame),
        }
    }

    /// `shouldCompressFrame`; Bun counts the UTF-16 units of the payload.
    fn compresses(&self, payload: &str, kind: &str) -> bool {
        self.deflate && self.remote && !self.webkit && kind != "frame" && payload.len() >= MIN_COMPRESS_BYTES && payload.encode_utf16().count() >= MIN_COMPRESS_BYTES
    }

    /// Closes it as the socket of a revoked device.
    fn revoke(&mut self) {
        let (code, reason) = fanout::DEVICE_REVOKED;
        self.closing = true;
        // Nothing held for it may follow the revocation.
        self.held = None;
        // Past the bound too: a revoked device must hear the close.
        let _ = self.out.frames.send(wire::close_frame(code, reason, false));
        let _ = self.control.send(Control::Closing(code, reason.to_string()));
    }

    fn send(&mut self, payload: &str, kind: &str) {
        let packed = if self.compresses(payload, kind) { wire::deflate(payload.as_bytes()) } else { None };
        let frame = match packed {
            Some(small) => wire::encode(wire::TEXT, &small, true, false),
            None => wire::encode(wire::TEXT, payload.as_bytes(), false, false),
        };
        self.push(frame);
    }
}

#[derive(Default)]
struct Sockets {
    /// By arrival: the order of the roster.
    by_seq: BTreeMap<u64, Socket>,
    next: u64,
}

impl Sockets {
    fn get(&mut self, id: &str) -> Option<&mut Socket> {
        self.by_seq.values_mut().find(|s| s.visitor.id == id)
    }

    fn roster(&self) -> Value {
        presence::frame(self.by_seq.values().filter(|s| !s.closing).filter_map(|s| Some((s.visitor.id.as_str(), s.window.as_ref()?))))
    }

    fn refresh_all(&mut self, world: &dyn World) {
        if self.by_seq.values().all(|s| s.visitor.device().is_none()) {
            return;
        }
        let rev = world.principals_rev();
        for socket in self.by_seq.values_mut() {
            refresh(world, &mut socket.visitor, rev);
        }
    }

    /// Frames each delivery once per way of taking it, and queues it.
    fn deliver(&mut self, seqs: &[u64], deliveries: Vec<Delivery>) {
        let (mut plain, mut packed): (Option<(String, Bytes)>, Option<(String, Bytes)>) = (None, None);
        for delivery in deliveries {
            let Some(socket) = seqs.get(delivery.client).and_then(|seq| self.by_seq.get_mut(seq)) else { continue };
            let compress = socket.compresses(&delivery.payload, &delivery.frame_type);
            let cached = if compress { &mut packed } else { &mut plain };
            let frame = match cached {
                Some((payload, frame)) if *payload == delivery.payload => frame.clone(),
                _ => {
                    let small = if compress { wire::deflate(delivery.payload.as_bytes()) } else { None };
                    let frame = match small {
                        Some(small) => wire::encode(wire::TEXT, &small, true, false),
                        None => wire::encode(wire::TEXT, delivery.payload.as_bytes(), false, false),
                    };
                    *cached = Some((delivery.payload, frame.clone()));
                    frame
                }
            };
            socket.push(frame);
        }
    }
}

/// What a fan-out tells the observers, once the sockets are free again.
enum Later {
    Card(Value),
    ExternalWait(Value),
    StreamAction(Value),
}

/// The rules of one fan-out over the sockets as they are.
struct Rules<'a> {
    world: &'a dyn World,
    sockets: &'a Sockets,
    later: RefCell<Vec<Later>>,
}

impl Rules<'_> {
    fn socket(&self, client: &Client) -> Option<&Socket> {
        self.sockets.by_seq.get(&client.data.as_u64()?)
    }
}

impl FanoutPorts for Rules<'_> {
    fn is_guest(&self, client: &Client) -> bool {
        self.socket(client).is_none_or(|s| s.visitor.is_guest())
    }
    fn may_receive_frame(&self, client: &Client, message: &Value) -> bool {
        self.socket(client).is_some_and(|s| may_receive(self.world, &s.visitor, message))
    }
    fn may_read_topic(&self, client: &Client, topic_id: &str) -> bool {
        self.socket(client).is_some_and(|s| may_read_topic(self.world, &s.visitor, topic_id))
    }
    fn receives_topic_delta(&self, client: &Client, topic_id: &str) -> bool {
        // `clientReceivesTopicDelta` of `server/lib/ws-topic-routing.ts`.
        self.socket(client).is_some_and(|s| s.open_topics.as_ref().is_none_or(|open| open.contains(topic_id) || s.focused.as_deref() == Some(topic_id)))
    }
    fn is_topic_frame(&self, frame_type: &str) -> bool {
        TOPIC_FRAMES.contains(&frame_type)
    }
    fn topic_id_of_session(&self, session_key: &str) -> Option<String> {
        self.world.topic_id_of_session(session_key)
    }
    fn present_topic(&self, topic: &Value) -> Option<Value> {
        self.world.present_topic(topic)
    }
    fn with_media_sizes(&self, message: Value) -> Value {
        self.world.with_media_sizes(message)
    }
    fn observe_card_frame(&self, card: &Value) {
        self.later.borrow_mut().push(Later::Card(card.clone()));
    }
    fn note_external_wait_frame(&self, message: &Value) {
        if frame_type(message).starts_with("task:") || matches!(frame_type(message), "mail-wait:changed" | "local-wait:changed") {
            self.later.borrow_mut().push(Later::ExternalWait(message.clone()));
        }
    }
    fn observe_stream_action(&self, observation: Value) {
        self.later.borrow_mut().push(Later::StreamAction(observation));
    }
    fn observer_of_device(&self, device_id: Option<&str>) -> Value {
        self.world.observer_of_device(device_id)
    }
    fn project_envelope(&self, observer: &Value, frame_type: &str, project: &Value) -> Value {
        self.world.project_envelope(observer, frame_type, project)
    }
    fn sees_project(&self, observer: &Value, project: &Value) -> bool {
        self.world.sees_project(observer, project)
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A random UUID, as `crypto.randomUUID` names a socket. `None` without randomness.
fn new_id() -> Option<String> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).ok()?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|b| format!("{b:02x}")).collect();
    Some(format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..]))
}

struct Inner {
    world: Arc<dyn World>,
    sockets: Mutex<Sockets>,
}

/// A window's place in the hub, given back when the window ends or its upgrade fails.
struct Place {
    hub: LocalHub,
    seq: u64,
}

impl Drop for Place {
    fn drop(&mut self) {
        lock(&self.hub.inner.sockets).by_seq.remove(&self.seq);
    }
}

/// A window the hub already counts, whose bytes do not flow yet.
pub struct Admitted {
    place: Place,
    visitor: Visitor,
    deflate: bool,
    out: Outbox,
    controls: Controls,
    queue: Queue,
}

/// The app sockets. Cloned freely: every clone is the same hub.
#[derive(Clone)]
pub struct LocalHub {
    inner: Arc<Inner>,
}

impl LocalHub {
    pub fn new(world: Arc<dyn World>) -> Self {
        Self { inner: Arc::new(Inner { world, sockets: Mutex::default() }) }
    }

    // --- what `server/utils.ts` offers.

    /// One fan-out: chooses the recipients, queues the frame, then tells the observers.
    fn fan(&self, exclude: Option<&str>, choose: impl FnOnce(&Rules, &[Client], Option<usize>) -> Vec<Delivery>) {
        let world = &*self.inner.world;
        let later = {
            let mut sockets = lock(&self.inner.sockets);
            sockets.refresh_all(world);
            let mut seqs = Vec::with_capacity(sockets.by_seq.len());
            let mut clients = Vec::with_capacity(sockets.by_seq.len());
            let mut excluded = None;
            for (seq, socket) in &sockets.by_seq {
                if exclude == Some(socket.visitor.id.as_str()) {
                    excluded = Some(clients.len());
                }
                seqs.push(*seq);
                clients.push(Client { open: !socket.closing, device_id: socket.visitor.device_id.clone(), focused_topic_id: socket.focused.clone(), data: json!(seq) });
            }
            let (deliveries, later) = {
                let rules = Rules { world, sockets: &sockets, later: RefCell::default() };
                let deliveries = choose(&rules, &clients, excluded);
                (deliveries, rules.later.into_inner())
            };
            sockets.deliver(&seqs, deliveries);
            later
        };
        for observed in later {
            match observed {
                Later::Card(card) => world.observe_card_frame(&card),
                Later::ExternalWait(message) => world.note_external_wait_frame(&message),
                Later::StreamAction(observation) => {
                    if let Some(Value::Object(payload)) = world.observe_stream_action(&observation) {
                        let mut frame = Map::new();
                        frame.insert("type".into(), "stream:action".into());
                        frame.extend(payload);
                        self.broadcast_to_all(Value::Object(frame));
                    }
                }
            }
        }
    }

    /// `broadcast`: every window but `exclude`; a guest gets none of these types.
    pub fn broadcast(&self, message: Value, exclude: Option<&str>) {
        self.inner.world.note_close_state_frame(&message);
        self.fan(exclude, |rules, clients, excluded| fanout::broadcast(rules, clients, message, excluded));
    }

    /// `broadcastToAll`: what `ctx.events.publish` reaches.
    pub fn broadcast_to_all(&self, message: Value) {
        match self.inner.world.own_frames(&message) {
            Some(own) => {
                let own = std::sync::Mutex::new(own);
                self.broadcast_to_all_with(message, |device| Some(own.lock().unwrap_or_else(std::sync::PoisonError::into_inner)(device)));
            }
            None => {
                self.inner.world.note_close_state_frame(&message);
                self.fan(None, |rules, clients, _| fanout::broadcast_to_all(rules, clients, message));
            }
        }
    }

    /// `broadcastToAll` with an `ownFrame`: the frame as the person behind a device gets it
    /// (their notice preferences). Same type, never for guests; `None` keeps the shared one.
    pub fn broadcast_to_all_with(&self, message: Value, own: impl Fn(Option<&str>) -> Option<Value>) {
        self.inner.world.note_close_state_frame(&message);
        self.fan(None, |rules, clients, _| {
            let mut deliveries = fanout::broadcast_to_all(rules, clients, message);
            for delivery in &mut deliveries {
                let Some(client) = clients.get(delivery.client).filter(|c| !rules.is_guest(c)) else { continue };
                if let Some(frame) = own(client.device_id.as_deref()) {
                    delivery.payload = js::stringify(&frame);
                }
            }
            deliveries
        });
    }

    /// `sendToPerson`: every window of one person, guests' sockets left out; how many it reached.
    /// `is_theirs` tells whether a device (`None`: a window with none) is the person's.
    pub fn send_to_person(&self, message: &Value, is_theirs: impl Fn(Option<&str>) -> bool) -> usize {
        let payload = js::stringify(message);
        let frame_type = message["type"].as_str().unwrap_or_default().to_string();
        let mut reached = 0;
        self.fan(None, |rules, clients, _| {
            let deliveries: Vec<Delivery> = clients
                .iter()
                .enumerate()
                .filter(|(_, c)| c.open && !rules.is_guest(c) && is_theirs(c.device_id.as_deref()))
                .map(|(client, _)| Delivery { client, payload: payload.clone(), frame_type: frame_type.clone() })
                .collect();
            reached = deliveries.len();
            deliveries
        });
        reached
    }

    /// `broadcastToTopic`: the windows with the topic in front.
    pub fn broadcast_to_topic(&self, topic_id: &str, message: Value, exclude: Option<&str>) {
        self.fan(exclude, |rules, clients, excluded| fanout::broadcast_to_topic(rules, clients, topic_id, &message, excluded));
    }

    /// `broadcastToTopicSubscribers`: the windows with the topic open.
    pub fn broadcast_to_topic_subscribers(&self, topic_id: &str, message: Value, exclude: Option<&str>) {
        self.fan(exclude, |rules, clients, excluded| fanout::broadcast_to_topic_subscribers(rules, clients, topic_id, &message, excluded));
    }

    /// `broadcastProject`: the row to who sees the project, a retraction to the others.
    pub fn broadcast_project(&self, kind: &str, project: &Value) {
        self.fan(None, |rules, clients, _| fanout::broadcast_project(rules, clients, kind, project));
    }

    /// `broadcastToProjectViewers`.
    pub fn broadcast_to_project_viewers(&self, message: &Value, project: &Value) {
        self.fan(None, |rules, clients, _| fanout::broadcast_to_project_viewers(rules, clients, message, project));
    }

    /// `sendToDevice`: every socket of one device, unfiltered (a revoked grant
    /// must still be told).
    pub fn send_to_device(&self, device_id: &str, message: &Value) {
        self.fan(None, |_, clients, _| fanout::send_to_device(clients, device_id, message));
    }

    /// `sendToPerson`: every window `of` takes by its device, guests' left out.
    /// Returns how many it reached.
    pub fn send_to_windows(&self, message: &Value, of: &dyn Fn(Option<&str>) -> bool) -> usize {
        let payload = topics_server_core::js::stringify(message);
        let frame_type = message["type"].as_str().unwrap_or_default().to_string();
        let reached = std::cell::Cell::new(0);
        self.fan(None, |rules, clients, _| {
            let found: Vec<Delivery> = clients
                .iter()
                .enumerate()
                .filter(|(_, c)| c.open && !rules.is_guest(c) && of(c.device_id.as_deref()))
                .map(|(client, _)| Delivery { client, payload: payload.clone(), frame_type: frame_type.clone() })
                .collect();
            reached.set(found.len());
            found
        });
        reached.get()
    }

    /// `closeDeviceSockets`: how many were closed. Only app sockets are held here.
    pub fn close_device_sockets(&self, device_id: &str) -> usize {
        let mut closed = 0;
        for socket in lock(&self.inner.sockets).by_seq.values_mut() {
            if socket.closing || socket.visitor.device_id.as_deref() != Some(device_id) {
                continue;
            }
            socket.revoke();
            closed += 1;
        }
        closed
    }

    /// Has this device an app socket open?
    pub fn connected(&self, device_id: &str) -> bool {
        lock(&self.inner.sockets).by_seq.values().any(|s| !s.closing && s.visitor.device_id.as_deref() == Some(device_id))
    }

    pub fn client_count(&self) -> usize {
        lock(&self.inner.sockets).by_seq.len()
    }

    // --- one socket.

    /// Puts a window in the hub before its upgrade is answered, as Bun does: what is said between the
    /// answer and the first byte waits for it. `None` without randomness.
    pub fn admit(&self, admission: Admission) -> Option<Admitted> {
        let Some(id) = new_id() else {
            eprintln!("[hub] no randomness: the socket is dropped");
            return None;
        };
        let (out, controls, queue) = transport::queues();
        let visitor = Visitor { id, device_id: admission.device_id, principals: admission.principals };
        let seq = {
            let mut sockets = lock(&self.inner.sockets);
            let seq = sockets.next;
            sockets.next += 1;
            sockets.by_seq.insert(seq, Socket {
                visitor: visitor.clone(),
                remote: admission.remote,
                webkit: admission.webkit,
                deflate: admission.deflate,
                closing: false,
                focused: None,
                open_topics: None,
                window: None,
                out: out.clone(),
                control: controls.sender.clone(),
                held: Some(Vec::new()),
            });
            seq
        };
        // SECURITY: the gate judged the upgrade before the socket was here, so a
        // revocation in between found nothing to close. Registered first, then
        // asked again: whatever changes from now on finds the socket.
        if self.lost_standing(&visitor) {
            if let Some(socket) = lock(&self.inner.sockets).by_seq.get_mut(&seq) {
                socket.revoke();
            }
        }
        let place = Place { hub: self.clone(), seq };
        Some(Admitted { place, visitor, deflate: admission.deflate, out, controls, queue })
    }

    /// Is this device less than what the gate admitted it as: revoked, demoted or
    /// in another person's hands? The changes `closeDeviceSockets` answers.
    fn lost_standing(&self, visitor: &Visitor) -> bool {
        let world = &*self.inner.world;
        let Some(device) = visitor.device() else { return false };
        if world.is_revoked(device) {
            return true;
        }
        let Some(admitted) = &visitor.principals else { return false };
        let now = world.resolve_principals(device);
        let person = |p: &Principals| p.list.iter().find(|g| g.kind == "person").map(|g| g.id.clone());
        (now.confined && !admitted.confined) || person(&now) != person(admitted)
    }

    /// Runs an upgraded socket to its end.
    pub async fn serve<S>(&self, stream: S, admission: Admission)
    where
        S: AsyncRead + AsyncWrite + Send + 'static,
    {
        if let Some(admitted) = self.admit(admission) {
            self.serve_admitted(stream, admitted).await;
        }
    }

    /// Runs the upgraded socket of an admitted window to its end.
    pub async fn serve_admitted<S>(&self, stream: S, admitted: Admitted)
    where
        S: AsyncRead + AsyncWrite + Send + 'static,
    {
        let Admitted { place, visitor, deflate, out, controls, queue } = admitted;
        let (id, seq) = (visitor.id.clone(), place.seq);
        let (read, write) = tokio::io::split(stream);
        let writer = transport::start_writer(write, queue, &out);
        eprintln!("[hub] client connected: {id}");

        // The database is read for it: off the threads that move bytes.
        let world = self.inner.world.clone();
        let greeting = tokio::task::spawn_blocking(move || greeting(&*world, visitor)).await.unwrap_or_else(|error| {
            eprintln!("[hub] the greeting stopped: {error}");
            Vec::new()
        });
        if let Some(socket) = lock(&self.inner.sockets).by_seq.get_mut(&seq) {
            if let Some(held) = socket.held.take() {
                for frame in &greeting {
                    socket.send(&js::stringify(frame), frame_type(frame));
                }
                for frame in held {
                    socket.push(frame);
                }
            }
        }

        let ended = transport::read_loop(read, deflate, &out, controls, |data| self.receive(&id, &data)).await;

        let roster = {
            let mut sockets = lock(&self.inner.sockets);
            let window = sockets.by_seq.remove(&seq).and_then(|s| s.window);
            window.filter(|w| !w.window_id.is_empty()).map(|_| sockets.roster())
        };
        self.inner.world.forget_socket(&id);
        eprintln!("[hub] client disconnected: {id} code={}", ended.code);
        if let Some(roster) = roster {
            self.broadcast_to_all(roster);
        }
        drop((out, place));
        transport::finish(writer, ended.broken).await;
    }

    /// One frame of a window.
    fn receive(&self, id: &str, data: &[u8]) {
        let world = &*self.inner.world;
        let guest = {
            let mut sockets = lock(&self.inner.sockets);
            let Some(socket) = sockets.get(id) else { return };
            if socket.visitor.device().is_some() {
                refresh(world, &mut socket.visitor, world.principals_rev());
            }
            socket.visitor.is_guest()
        };
        match inbound::dispatch(data, id, guest) {
            Action::Drop => {}
            // What Bun did with its own state.
            Action::ToBun => {
                if let Some(frame) = inbound::parse(data) {
                    self.handle(id, &frame, guest);
                }
            }
            Action::PublishFocused { topic, frame } => self.broadcast_to_topic(&topic, frame, Some(id)),
            Action::PublishOthers(frame) => self.broadcast(frame, Some(id)),
            Action::PublishAll(frame) => self.broadcast_to_all(frame),
            Action::Presence(window) => {
                let roster = {
                    let mut sockets = lock(&self.inner.sockets);
                    let Some(socket) = sockets.get(id) else { return };
                    socket.window = Some(*window);
                    sockets.roster()
                };
                self.broadcast_to_all(roster);
            }
        }
    }

    /// `ping`, `focus` and `subscribe`, already validated.
    fn handle(&self, id: &str, frame: &Map<String, Value>, guest: bool) {
        let world = &*self.inner.world;
        match frame.get("type").and_then(Value::as_str) {
            Some("ping") => {
                if let Some(socket) = lock(&self.inner.sockets).get(id) {
                    socket.push(wire::encode(wire::TEXT, br#"{"type":"pong"}"#, false, false));
                }
            }
            Some("focus") => {
                if let Some(socket) = lock(&self.inner.sockets).get(id) {
                    socket.focused = frame.get("topicId").and_then(Value::as_str).map(str::to_string);
                }
                world.set_focus(id, frame, guest);
            }
            Some("subscribe") => {
                let next: Vec<String> = frame.get("topicIds").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect();
                let (visitor, joined) = {
                    let mut sockets = lock(&self.inner.sockets);
                    let Some(socket) = sockets.get(id) else { return };
                    // Not on the first set: until then the window got every delta.
                    let joined: HashSet<String> = match &socket.open_topics {
                        Some(before) => next.iter().filter(|t| !before.contains(*t)).cloned().collect(),
                        None => HashSet::new(),
                    };
                    socket.open_topics = Some(next.into_iter().collect());
                    (socket.visitor.clone(), joined)
                };
                if joined.is_empty() {
                    return;
                }
                let wanted = |topic: Option<&str>| topic.is_some_and(|t| joined.contains(t) && may_read_topic(world, &visitor, t));
                let mut frames = world.catchup(&wanted);
                frames.retain(|f| may_receive(world, &visitor, f));
                if let Some(socket) = lock(&self.inner.sockets).get(id) {
                    for frame in &frames {
                        socket.send(&js::stringify(frame), "stream:catchup");
                    }
                }
            }
            _ => {}
        }
    }
}

/// The burst a window gets when it opens. A guest is given only the handshake
/// and what was granted to it: the burst goes by no fan-out, so it is judged here.
fn greeting(world: &dyn World, mut visitor: Visitor) -> Vec<Value> {
    if visitor.device().is_some() {
        refresh(world, &mut visitor, world.principals_rev());
    }
    let guest = visitor.is_guest();
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    let mut frames = vec![json!({ "type": "connected", "clientId": visitor.id })];
    frames.extend(world.banners());
    frames.push(json!({
        "type": "welcome",
        "serverVersion": world.server_version(),
        "protocolVersion": PROTOCOL_VERSION,
        "capabilities": CAPABILITIES,
        "serverTime": now,
        "clientId": visitor.id,
    }));
    frames.extend(world.bundle_rev().map(|rev| json!({ "type": "ui:bundle-rev", "rev": rev })));
    // The owner's state is not even read for a guest.
    if !guest {
        frames.extend(world.state());
    }
    // A guest is asked about the topic before its row is flushed.
    frames.extend(world.catchup(&|topic| !guest || topic.is_some_and(|t| may_read_topic(world, &visitor, t))));
    frames.extend(world.tail());
    frames.retain(|f| GUEST_HANDSHAKE_FRAMES.contains(&frame_type(f)) || may_receive(world, &visitor, f));
    frames
}

#[cfg(test)]
#[path = "local_tests.rs"]
mod tests;
