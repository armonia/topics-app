//! The proxy of `server/services/relay-client.ts` (`creaProxyTubo`): requests
//! and sockets arriving through the pipe, replayed against the tunnel listener.
//!
//! A plain state machine with a single owner, like the JavaScript original on
//! its event loop: frames go in through [`ProxyTube::receive_frame`], what the
//! local side does comes back through [`ProxyTube::local_event`], and every
//! frame for the relay is handed to the `send` callback.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;

use serde_json::json;

use crate::http::{self, Headers, ResponseHead};
use crate::js;
use crate::protocol::*;
use crate::ws::{self, WsClose};

/// A log sink.
pub type Log = Arc<dyn Fn(&str) + Send + Sync>;

/// Where the frames for the relay go: session id and payload.
type SendFrame = Box<dyn FnMut(&str, String) + Send>;

/// Identifies one piece of local work (a request or a socket).
pub type TaskId = u64;

/// A request to replay against the tunnel listener.
#[derive(Debug, Clone)]
pub struct LocalRequest {
    pub url: String,
    pub method: String,
    /// Already combined as `fetch` does; values are bytes (latin-1).
    pub headers: Vec<(String, Vec<u8>)>,
    pub body: Option<Vec<u8>>,
}

#[derive(Debug, Clone)]
pub struct LocalSocketRequest {
    pub url: String,
    pub headers: Headers,
    pub protocols: Vec<String>,
}

/// What the local side reports about a task.
#[derive(Debug)]
pub enum LocalEvent {
    /// Response head. `headers` are sorted and combined like a `Headers`
    /// object, `set-cookie` apart, one entry per cookie.
    Head {
        status: u16,
        headers: Headers,
    },
    Chunk(Vec<u8>),
    End,
    /// The request failed: before or after the head.
    Failed,
    SocketOpen {
        protocol: Option<String>,
    },
    SocketMessage(Data),
    SocketFailed,
    SocketClosed {
        code: u16,
        reason: String,
    },
}

/// Cancels a request. Dropping it does not.
pub trait LocalTask: Send {
    fn cancel(&mut self);
}

/// An open (or opening) socket towards the tunnel listener.
pub trait LocalSocket: Send {
    fn send(&mut self, data: Data) -> bool;
    /// `None` is `close()` with no arguments.
    fn close(&mut self, with: Option<WsClose>);
}

/// Where requests are replayed. The real one is [`crate::local::Tunnel`].
pub trait Local: Send {
    fn request(&mut self, id: TaskId, request: LocalRequest) -> Box<dyn LocalTask>;
    /// `None` when the socket cannot even be created.
    fn socket(&mut self, id: TaskId, request: LocalSocketRequest) -> Option<Box<dyn LocalSocket>>;
}

const MAX_IN_FLIGHT: usize = 32;
const MAX_SESSIONS: usize = 64;
/// Seats a paired device always finds free.
const DEVICE_RESERVE: usize = 8;
const MAX_SOCKETS: usize = 16;
/// "Try again later": the guest cannot keep up with the socket.
const WS_BACKLOG_CLOSE: u16 = 1013;

#[derive(Debug, Clone)]
pub struct ProxyOptions {
    /// `None`: not configured, and requests are refused saying so.
    pub tunnel_port: Option<u32>,
    pub tunnel_tls: bool,
    pub max_frame: usize,
    pub max_streams: usize,
    pub max_stream_bytes: usize,
    pub max_in_flight: usize,
    pub max_sockets: usize,
    pub max_sessions: usize,
    pub device_reserve: usize,
    pub backlog_max: usize,
    pub credit: i64,
}

impl Default for ProxyOptions {
    fn default() -> Self {
        ProxyOptions {
            tunnel_port: None,
            tunnel_tls: false,
            max_frame: BYTES_PER_FRAME,
            max_streams: 64,
            max_stream_bytes: 16 * 1024 * 1024,
            max_in_flight: MAX_IN_FLIGHT,
            max_sockets: MAX_SOCKETS,
            max_sessions: MAX_SESSIONS,
            device_reserve: DEVICE_RESERVE,
            backlog_max: BACKLOG_MAX,
            credit: INITIAL_CREDIT,
        }
    }
}

struct Session {
    generation: u64,
    role: Role,
    reassembler: Reassembler,
    counter: StreamCounter,
    /// Requests in flight, by the stream of the request.
    in_flight: BTreeMap<u64, TaskId>,
    /// Live sockets, by the stream of the guest channel.
    sockets: BTreeMap<u64, TaskId>,
    /// The same ones, by the stream of the machine channel.
    by_channel: BTreeMap<u64, TaskId>,
    /// Sockets already dead for everybody, kept only to finish opening.
    opening: BTreeSet<TaskId>,
}

/// The response lane of one request: holds one piece back so `fin` goes on the last.
struct Exit {
    s: u64,
    head: String,
    n: u64,
    opened: bool,
    pending: Option<String>,
    done: bool,
}

impl Exit {
    fn new(s: u64, head: String) -> Self {
        Exit { s, head, n: 0, opened: false, pending: None, done: false }
    }

    fn open_frame(&mut self, d: Option<String>, fin: bool) -> Frame {
        self.opened = true;
        Frame::Open {
            s: self.s,
            k: http::KIND_RESPONSE.into(),
            h: Some(self.head.clone()),
            data: d.map(|d| (Encoding::Binary, d)),
            fin,
            channel: false,
        }
    }

    fn emit(&mut self, d: String, fin: bool, out: &mut Vec<Frame>) {
        if !self.opened {
            let f = self.open_frame(Some(d), fin);
            out.push(f);
            return;
        }
        self.n += 1;
        out.push(Frame::Data { s: self.s, n: self.n, e: Encoding::Binary, d, fin, end_of_message: false });
    }

    fn piece(&mut self, d: String, out: &mut Vec<Frame>) {
        if self.done {
            return;
        }
        if let Some(previous) = self.pending.replace(d) {
            self.emit(previous, false, out);
        }
    }

    fn finish(&mut self, out: &mut Vec<Frame>) {
        if self.done {
            return;
        }
        self.done = true;
        if let Some(last) = self.pending.take() {
            self.emit(last, true, out);
        } else if !self.opened {
            let f = self.open_frame(None, true);
            out.push(f);
        }
    }

    /// The body broke halfway: the lane is opened anyway, so the guest knows
    /// which request died.
    fn abort(&mut self, reason: Reason, out: &mut Vec<Frame>) {
        if self.done {
            return;
        }
        self.done = true;
        if !self.opened {
            let f = self.open_frame(None, false);
            out.push(f);
        }
        out.push(Frame::Reset { s: self.s, reason });
    }
}

struct RequestTask {
    sid: String,
    generation: u64,
    s: u64,
    exit: Option<Exit>,
    handle: Box<dyn LocalTask>,
}

struct SocketTask {
    sid: String,
    generation: u64,
    /// The stream of the guest channel: the name of the socket on both ends.
    s_in: u64,
    s_out: u64,
    handle: Option<Box<dyn LocalSocket>>,
    channel: ChannelWriter,
    /// What the guest sent before the real socket was open.
    queue: Vec<(Data, usize)>,
    opened: bool,
    finished: bool,
    close_on_open: Option<WsClose>,
}

#[derive(Default)]
struct CloseOptions {
    declare: Option<WsClose>,
    silent: bool,
    close_local: Option<WsClose>,
}

pub struct ProxyTube<L: Local> {
    options: ProxyOptions,
    local: L,
    send: SendFrame,
    log: Log,
    sessions: HashMap<String, Session>,
    requests: HashMap<TaskId, RequestTask>,
    sockets: HashMap<TaskId, SocketTask>,
    next_task: TaskId,
    next_refused: TaskId,
    next_generation: u64,
}

/// `new Headers(...)`: trimmed values, duplicates combined, latin-1 only.
fn fetch_headers(pairs: &[(String, String)]) -> Option<Vec<(String, Vec<u8>)>> {
    let mut out: Vec<(String, Vec<u8>)> = Vec::new();
    for (name, value) in pairs {
        let value = value.trim_matches(['\t', '\n', '\r', ' ']);
        let bytes = value.chars().map(|c| u8::try_from(u32::from(c)).ok()).collect::<Option<Vec<u8>>>()?;
        match out.iter_mut().find(|(n, _)| n == name) {
            Some((_, v)) => {
                v.extend_from_slice(if name == "cookie" { b"; " } else { b", " });
                v.extend_from_slice(&bytes);
            }
            None => out.push((name.clone(), bytes)),
        }
    }
    Some(out)
}

impl<L: Local> ProxyTube<L> {
    pub fn new(options: ProxyOptions, local: L, send: impl FnMut(&str, String) + Send + 'static, log: Log) -> Self {
        let mut options = options;
        // The reserve cannot eat the whole ceiling.
        options.device_reserve = options.device_reserve.min(options.max_sessions.saturating_sub(1));
        ProxyTube {
            options,
            local,
            send: Box::new(send),
            log,
            sessions: HashMap::new(),
            requests: HashMap::new(),
            sockets: HashMap::new(),
            next_task: 1,
            next_refused: TaskId::MAX,
            next_generation: 1,
        }
    }

    pub fn sessions_open(&self) -> usize {
        self.sessions.len()
    }
    pub fn in_flight(&self, sid: &str) -> usize {
        self.sessions.get(sid).map_or(0, |s| s.in_flight.len())
    }
    pub fn socket_count(&self, sid: &str) -> usize {
        self.sessions.get(sid).map_or(0, |s| s.sockets.len())
    }
    pub fn role(&self, sid: &str) -> Option<Role> {
        self.sessions.get(sid).map(|s| s.role)
    }

    fn has_room(&self, role: Role) -> bool {
        if self.sessions.len() >= self.options.max_sessions {
            return false;
        }
        role == Role::Device || self.sessions.len() < self.options.max_sessions - self.options.device_reserve
    }

    fn new_session(&mut self, sid: &str, role: Role) {
        self.next_generation += 1;
        let session = Session {
            generation: self.next_generation,
            role,
            reassembler: Reassembler::with_limits(Side::Guest, self.options.max_streams, self.options.max_stream_bytes),
            counter: StreamCounter::new(Side::Host),
            in_flight: BTreeMap::new(),
            sockets: BTreeMap::new(),
            by_channel: BTreeMap::new(),
            opening: BTreeSet::new(),
        };
        self.sessions.insert(sid.to_owned(), session);
    }

    /// The session a task belongs to, if it is still the same one.
    fn session(&mut self, sid: &str, generation: u64) -> Option<&mut Session> {
        self.sessions.get_mut(sid).filter(|s| s.generation == generation)
    }

    /// A session that left gets nothing: its name may be reused, and a late
    /// frame would burn stream numbers of whoever took it.
    fn emit(&mut self, sid: &str, generation: u64, frames: impl IntoIterator<Item = Frame>) {
        if self.session(sid, generation).is_none() {
            return;
        }
        for f in frames {
            (self.send)(sid, f.to_json());
        }
    }

    fn next_stream(&mut self, sid: &str, generation: u64) -> Option<u64> {
        Some(self.session(sid, generation)?.counter.next())
    }

    /// A short response sent whole: the declared refusals.
    fn answer_now(&mut self, sid: &str, generation: u64, re: u64, status: u16, error: &str) {
        let body = json!({ "error": error }).to_string();
        let Some(s) = self.next_stream(sid, generation) else { return };
        let head = ResponseHead { re, status, headers: Some(vec![("content-type".into(), "application/json".into())]) };
        let mut exit = Exit::new(s, head.to_json());
        let mut out = Vec::new();
        for p in split_binary(body.as_bytes(), self.options.max_frame) {
            exit.piece(p, &mut out);
        }
        exit.finish(&mut out);
        self.emit(sid, generation, out);
    }

    fn serve_request(&mut self, sid: &str, generation: u64, s: u64, head: Option<String>, body: Data) {
        let Some(t) = http::read_request_head(head.as_deref()) else {
            self.emit(sid, generation, [Frame::Reset { s, reason: Reason::BadFrame }]);
            return;
        };
        let Some(port) = self.options.tunnel_port else {
            (self.log)("[relay] request refused: the tunnel port is not configured");
            self.answer_now(sid, generation, s, 503, "remote-access-not-configured");
            return;
        };
        let Some(url) = http::resolve_local_url(port, &t.path, self.options.tunnel_tls) else {
            self.answer_now(sid, generation, s, 400, "bad-path");
            return;
        };
        let max_in_flight = self.options.max_in_flight;
        let Some(session) = self.session(sid, generation) else { return };
        if session.in_flight.len() >= max_in_flight {
            self.emit(sid, generation, [Frame::Reset { s, reason: Reason::TooManyStreams }]);
            return;
        }
        let mut pairs = http::request_headers(t.headers.as_deref().unwrap_or(&[]));
        if let Some(ip) = &t.ip {
            pairs.retain(|(n, _)| n != "x-forwarded-for");
            pairs.push(("x-forwarded-for".into(), ip.clone()));
        }
        let Some(headers) = fetch_headers(&pairs) else {
            self.answer_now(sid, generation, s, 502, "upstream-unreachable");
            return;
        };
        let no_body = t.method == "GET" || t.method == "HEAD";
        // A request with no data still carries an empty string as its body.
        let body = match body {
            _ if no_body => None,
            Data::Text(text) => Some(text.into_bytes()),
            Data::Binary(b) => Some(b),
        };
        let id = self.next_task;
        self.next_task += 1;
        let request = LocalRequest { url: url.to_string(), method: t.method, headers, body };
        let handle = self.local.request(id, request);
        if let Some(session) = self.session(sid, generation) {
            session.in_flight.insert(s, id);
        }
        self.requests.insert(id, RequestTask { sid: sid.to_owned(), generation, s, exit: None, handle });
    }

    /// Aborts a request. The frames of the dying response lane are returned:
    /// Bun writes them after whatever the current frame writes.
    fn stop_request(&mut self, sid: &str, s: u64) -> Vec<Frame> {
        let mut out = Vec::new();
        let Some(session) = self.sessions.get_mut(sid) else { return out };
        let Some(id) = session.in_flight.remove(&s) else { return out };
        if let Some(mut task) = self.requests.remove(&id) {
            task.handle.cancel();
            if let Some(exit) = &mut task.exit {
                exit.abort(Reason::Aborted, &mut out);
            }
        }
        out
    }

    fn declare_close(&mut self, sid: &str, generation: u64, s_in: u64, c: &WsClose) {
        let Some(s) = self.next_stream(sid, generation) else { return };
        let data = Data::Text(c.to_json());
        let head = ws::ws_closed_head(s_in);
        let frames = compose_stream(s, ws::KIND_WS_CLOSED, Some(&head), Some(&data), self.options.max_frame);
        self.emit(sid, generation, frames);
    }

    /// The socket dies, and it is said once.
    fn close_socket(&mut self, id: TaskId, options: CloseOptions) {
        let Some(sk) = self.sockets.get_mut(&id) else { return };
        if sk.finished {
            return;
        }
        sk.finished = true;
        let (sid, generation, s_in, s_out) = (sk.sid.clone(), sk.generation, sk.s_in, sk.s_out);
        if let Some(session) = self.sessions.get_mut(&sid).filter(|s| s.generation == generation) {
            session.sockets.remove(&s_in);
            session.by_channel.remove(&s_out);
            session.reassembler.forget(s_in);
        }
        if let (false, Some(c)) = (options.silent, &options.declare) {
            self.declare_close(&sid, generation, s_in, c);
        }
        let mut out = Vec::new();
        let Some(sk) = self.sockets.get_mut(&id) else { return };
        sk.channel.close(Reason::Aborted, &mut out);
        if !options.silent {
            out.push(Frame::Reset { s: s_in, reason: Reason::Aborted });
        }
        // A close code can only be said once the handshake is over: keep the
        // socket until it opens when the code matters.
        if options.close_local.is_some() && !sk.opened && sk.handle.is_some() {
            sk.close_on_open = options.close_local;
            if let Some(session) = self.sessions.get_mut(&sid).filter(|s| s.generation == generation) {
                session.opening.insert(id);
            }
            self.emit(&sid, generation, out);
        } else {
            let handle = sk.handle.take();
            self.sockets.remove(&id);
            // The frames go out before the real socket is closed.
            self.emit(&sid, generation, out);
            if let Some(mut handle) = handle {
                handle.close(options.close_local);
            }
        }
    }

    /// The upgrade failed: the machine channel is opened anyway, the only place
    /// where the guest can read why.
    fn refuse_socket(&mut self, id: TaskId, status: u16) {
        let Some(sk) = self.sockets.get_mut(&id) else { return };
        if sk.finished {
            return;
        }
        let head = ws::WsOpenedHead { re: sk.s_in, status, protocol: None }.to_json();
        let mut out = Vec::new();
        sk.channel.open(ws::KIND_WS_OPENED, Some(&head), &mut out);
        let (sid, generation) = (sk.sid.clone(), sk.generation);
        self.emit(&sid, generation, out);
        self.close_socket(id, CloseOptions::default());
    }

    /// A guest message to the real socket; credit goes back only after delivery.
    fn deliver(&mut self, id: TaskId, data: Data, bytes: usize) {
        let Some(sk) = self.sockets.get_mut(&id) else { return };
        if let Some(handle) = &mut sk.handle {
            if !handle.send(data) {
                return;
            }
        }
        let (sid, generation, s_in) = (sk.sid.clone(), sk.generation, sk.s_in);
        self.emit(&sid, generation, [credit_for(s_in, bytes)]);
    }

    fn open_socket(&mut self, sid: &str, generation: u64, s_in: u64, head: Option<String>) {
        let discard = |this: &mut Self, reason| {
            this.emit(sid, generation, [Frame::Reset { s: s_in, reason }]);
            if let Some(session) = this.session(sid, generation) {
                session.reassembler.forget(s_in);
            }
        };
        let Some(t) = ws::read_ws_head(head.as_deref()) else { return discard(self, Reason::BadFrame) };
        if self.socket_count(sid) >= self.options.max_sockets {
            return discard(self, Reason::TooManyStreams);
        }
        let Some(s_out) = self.next_stream(sid, generation) else { return };
        let channel = ChannelWriter::new(s_out, self.options.max_frame, self.options.credit, self.options.backlog_max);
        let target = match self.options.tunnel_port {
            None => Err(503),
            Some(port) => http::resolve_local_url(port, &t.path, self.options.tunnel_tls).ok_or(400),
        };
        // Task ids number what reaches the local side; a socket refused before
        // that takes one from the other end of the range.
        let id = if target.is_ok() {
            self.next_task += 1;
            self.next_task - 1
        } else {
            self.next_refused -= 1;
            self.next_refused
        };
        self.sockets.insert(
            id,
            SocketTask {
                sid: sid.to_owned(),
                generation,
                s_in,
                s_out,
                handle: None,
                channel,
                queue: Vec::new(),
                opened: false,
                finished: false,
                close_on_open: None,
            },
        );
        if let Some(session) = self.session(sid, generation) {
            session.sockets.insert(s_in, id);
            session.by_channel.insert(s_out, id);
        }
        let url = match target {
            Ok(url) => url.to_string(),
            Err(status) => {
                if status == 503 {
                    (self.log)("[relay] socket refused: the tunnel port is not configured");
                }
                return self.refuse_socket(id, status);
            }
        };
        // Bun replaces the leading "http" only, so https becomes wss.
        let url = format!("ws{}", url.strip_prefix("http").unwrap_or(&url));
        // `Object.fromEntries`: a repeated header keeps its last value only.
        let mut headers: Headers = Vec::new();
        for (n, v) in ws::upgrade_headers(t.headers.as_deref().unwrap_or(&[])) {
            match headers.iter_mut().find(|(name, _)| *name == n) {
                Some(slot) => slot.1 = v,
                None => headers.push((n, v)),
            }
        }
        let request = LocalSocketRequest { url, headers, protocols: t.protocols.unwrap_or_default() };
        match self.local.socket(id, request) {
            Some(handle) => {
                if let Some(sk) = self.sockets.get_mut(&id) {
                    sk.handle = Some(handle);
                }
            }
            None => self.refuse_socket(id, 502),
        }
    }

    /// The guest closes: the real socket gets the code it asked for, when it is
    /// one that may be sent.
    fn close_from_guest(&mut self, sid: &str, generation: u64, s: u64, head: Option<String>, body: &Data) {
        let (Some(w), Some(c)) = (ws::read_ws_closed_head(head.as_deref()), ws::read_ws_close(Some(body))) else {
            self.emit(sid, generation, [Frame::Reset { s, reason: Reason::BadFrame }]);
            return;
        };
        let Some(id) = self.session(sid, generation).and_then(|x| x.sockets.get(&w).copied()) else { return };
        let code = if ws::sendable_code(c.code) { c.code } else { ws::CLOSE_NORMAL };
        let close_local = Some(WsClose { code, reason: c.reason });
        self.close_socket(id, CloseOptions { silent: true, close_local, ..Default::default() });
    }

    /// An end attached to the relay: its session starts here, with its role.
    pub fn guest_joined(&mut self, sid: &str, role: Role) {
        // The same id coming back is a new session, not the old one going on.
        if self.sessions.contains_key(sid) {
            self.guest_left(sid);
        }
        if !self.has_room(role) {
            (self.log)(&format!(
                "[relay] {} session refused: {} sessions already open",
                role.as_str(),
                self.sessions.len()
            ));
            return;
        }
        self.new_session(sid, role);
    }

    pub fn guest_left(&mut self, sid: &str) {
        let Some(session) = self.sessions.remove(sid) else { return };
        for id in session.in_flight.values() {
            if let Some(mut task) = self.requests.remove(id) {
                task.handle.cancel();
            }
        }
        for id in session.sockets.values().chain(session.opening.iter()) {
            if let Some(mut sk) = self.sockets.remove(id) {
                if let Some(mut handle) = sk.handle.take() {
                    handle.close(None);
                }
            }
        }
    }

    /// The thread dropped: no response in flight has anywhere to go.
    pub fn close_all(&mut self) {
        let sids: Vec<String> = self.sessions.keys().cloned().collect();
        for sid in sids {
            self.guest_left(&sid);
        }
    }

    /// A frame arrived for the session `sid`.
    pub fn receive_frame(&mut self, sid: &str, frame: &Frame) {
        if !self.sessions.contains_key(sid) {
            // Served anyway (a lost `guest-joined` must not break the work), as
            // a guest: the least one can be.
            if !self.has_room(Role::Guest) {
                let reset = Frame::Reset { s: frame.stream(), reason: Reason::TooManyStreams };
                (self.send)(sid, reset.to_json());
                return;
            }
            self.new_session(sid, Role::Guest);
        }
        let Some(session) = self.sessions.get_mut(sid) else { return };
        let generation = session.generation;
        match session.reassembler.receive(frame) {
            Outcome::Complete { s, k, h, data } => {
                if k == ws::KIND_WS_CLOSED {
                    self.close_from_guest(sid, generation, s, h, &data);
                } else if k != http::KIND_REQUEST {
                    // An unknown kind closes that stream only: the extension point.
                    self.emit(sid, generation, [Frame::Reset { s, reason: Reason::BadFrame }]);
                } else {
                    self.serve_request(sid, generation, s, h, data);
                }
            }
            Outcome::Open { s, k, h, channel } => {
                if channel && k == ws::KIND_WS {
                    self.open_socket(sid, generation, s, h);
                } else if channel || k != http::KIND_REQUEST {
                    session.reassembler.forget(s);
                    self.emit(sid, generation, [Frame::Reset { s, reason: Reason::BadFrame }]);
                }
            }
            Outcome::Message { s, data, bytes, .. } => {
                let id = session.sockets.get(&s).copied();
                match id.filter(|id| self.sockets.get(id).is_some_and(|sk| !sk.finished)) {
                    None => self.emit(sid, generation, [Frame::Reset { s, reason: Reason::BadFrame }]),
                    Some(id) => {
                        // Still opening: no credit goes back, which is what
                        // narrows the window of the guest.
                        match self.sockets.get_mut(&id) {
                            Some(sk) if !sk.opened => sk.queue.push((data, bytes)),
                            _ => self.deliver(id, data, bytes),
                        }
                    }
                }
            }
            Outcome::Credit { s, c } => {
                let Some(id) = session.by_channel.get(&s).copied() else { return };
                let mut out = Vec::new();
                if let Some(sk) = self.sockets.get_mut(&id) {
                    sk.channel.reload(c, &mut out);
                }
                self.emit(sid, generation, out);
            }
            Outcome::Error { s, reason } => {
                let id = session.sockets.get(&s).copied();
                let dying = self.stop_request(sid, s);
                if let Some(id) = id {
                    self.close_socket(id, CloseOptions { silent: true, ..Default::default() });
                }
                self.emit(sid, generation, [Frame::Reset { s, reason }]);
                self.emit(sid, generation, dying);
            }
            Outcome::Closed { s, .. } => {
                let id = session.sockets.get(&s).copied();
                let dying = self.stop_request(sid, s);
                if let Some(id) = id {
                    self.close_socket(id, CloseOptions { silent: true, ..Default::default() });
                }
                self.emit(sid, generation, dying);
            }
            Outcome::Partial { .. } => {}
        }
    }

    /// What the local side did. Events of forgotten tasks are dropped.
    pub fn local_event(&mut self, id: TaskId, event: LocalEvent) {
        if self.requests.contains_key(&id) {
            self.request_event(id, event);
        } else if self.sockets.contains_key(&id) {
            self.socket_event(id, event);
        }
    }

    fn finish_request(&mut self, id: TaskId) {
        if let Some(task) = self.requests.remove(&id) {
            if let Some(session) = self.session(&task.sid, task.generation) {
                session.in_flight.remove(&task.s);
            }
        }
    }

    fn request_event(&mut self, id: TaskId, event: LocalEvent) {
        let Some(task) = self.requests.get_mut(&id) else { return };
        let (sid, generation, s) = (task.sid.clone(), task.generation, task.s);
        let max = self.options.max_frame;
        let mut out = Vec::new();
        match event {
            LocalEvent::Head { status, headers } => {
                let Some(s_out) = self.next_stream(&sid, generation) else { return };
                let head = ResponseHead { re: s, status, headers: Some(http::response_headers(&headers)) };
                if let Some(task) = self.requests.get_mut(&id) {
                    task.exit = Some(Exit::new(s_out, head.to_json()));
                }
            }
            LocalEvent::Chunk(bytes) => {
                if let Some(exit) = &mut task.exit {
                    for p in split_binary(&bytes, max) {
                        exit.piece(p, &mut out);
                    }
                }
                self.emit(&sid, generation, out);
            }
            LocalEvent::End => {
                if let Some(exit) = &mut task.exit {
                    exit.finish(&mut out);
                }
                self.emit(&sid, generation, out);
                self.finish_request(id);
            }
            LocalEvent::Failed => {
                match &mut task.exit {
                    Some(exit) => {
                        exit.abort(Reason::Aborted, &mut out);
                        self.emit(&sid, generation, out);
                    }
                    None => self.answer_now(&sid, generation, s, 502, "upstream-unreachable"),
                }
                self.finish_request(id);
            }
            _ => {}
        }
    }

    fn socket_event(&mut self, id: TaskId, event: LocalEvent) {
        let Some(sk) = self.sockets.get_mut(&id) else { return };
        let (sid, generation) = (sk.sid.clone(), sk.generation);
        match event {
            LocalEvent::SocketOpen { protocol } => {
                if let Some(session) = self.sessions.get_mut(&sid) {
                    session.opening.remove(&id);
                }
                if sk.finished {
                    // Dead before being born: the first and last chance to say the code.
                    let code = sk.close_on_open.take();
                    if let Some(mut handle) = sk.handle.take() {
                        handle.close(code);
                    }
                    self.sockets.remove(&id);
                    return;
                }
                sk.opened = true;
                let protocol = protocol.filter(|p| !p.is_empty());
                let head = ws::WsOpenedHead { re: sk.s_in, status: ws::WS_OPEN, protocol }.to_json();
                let queue = std::mem::take(&mut sk.queue);
                let mut out = Vec::new();
                sk.channel.open(ws::KIND_WS_OPENED, Some(&head), &mut out);
                self.emit(&sid, generation, out);
                for (data, bytes) in queue {
                    self.deliver(id, data, bytes);
                }
            }
            LocalEvent::SocketMessage(data) => {
                if sk.finished {
                    return;
                }
                let mut out = Vec::new();
                let sent = sk.channel.send(data, &mut out);
                self.emit(&sid, generation, out);
                if sent == Sent::TooMuch {
                    let declare = Some(WsClose { code: WS_BACKLOG_CLOSE, reason: "backpressure".into() });
                    self.close_socket(id, CloseOptions { declare, ..Default::default() });
                }
            }
            LocalEvent::SocketFailed => {
                if let Some(session) = self.sessions.get_mut(&sid) {
                    session.opening.remove(&id);
                }
                if sk.finished {
                    self.sockets.remove(&id);
                } else if !sk.opened {
                    self.refuse_socket(id, 502);
                }
            }
            LocalEvent::SocketClosed { code, reason } => {
                if let Some(session) = self.sessions.get_mut(&sid) {
                    session.opening.remove(&id);
                }
                if sk.finished {
                    self.sockets.remove(&id);
                } else if !sk.opened {
                    self.refuse_socket(id, 502);
                } else {
                    let code = if (1000..=4999).contains(&code) { code } else { ws::CLOSE_ABNORMAL };
                    let reason = js::prefix(&reason, 512).to_owned();
                    let declare = Some(WsClose { code, reason });
                    self.close_socket(id, CloseOptions { declare, ..Default::default() });
                }
            }
            _ => {}
        }
    }
}
