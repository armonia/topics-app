//! `shared/relay-protocol.ts`: the envelope the relay reads, and the pipe that
//! travels inside `payload`.

use std::collections::{BTreeSet, HashMap, VecDeque};

use serde_json::{json, Map, Value};

use crate::js;

pub const PROTOCOL_VERSION: u64 = 1;
/// Close code for a message envelope the receiver cannot parse.
pub const BAD_MESSAGE_CLOSE: u16 = 4002;
pub const PING_FRAME: &str = r#"{"t":"ping"}"#;

/// Content bytes per frame before encoding.
pub const BYTES_PER_FRAME: usize = 96 * 1024;
/// Largest data field accepted on an incoming frame.
pub const DATA_MAX: usize = 256 * 1024;
pub const INITIAL_CREDIT: i64 = 512 * 1024;
pub const BACKLOG_MAX: usize = 4 * 1024 * 1024;
pub const CLOUDFLARE_LIMIT: usize = 32 * 1024 * 1024;

pub const DENIAL_REASONS: [&str; 6] =
    ["bad-version", "bad-token", "unknown-installation", "expired", "revoked", "host-offline"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Guest,
    Device,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Role::Guest => "guest",
            Role::Device => "device",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "guest" => Some(Role::Guest),
            "device" => Some(Role::Device),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Message {
    Hello { installation_id: String, token: String },
    GuestOpen { installation_id: String, share_ref: String },
    ToGuest { to: String, payload: String },
    ToHost { payload: String },
    Ready { session_id: Option<String> },
    GuestJoined { session_id: String, role: Option<Role> },
    GuestLeft { session_id: String, role: Option<Role> },
    Ping,
    Pong,
    ShareRefs { refs: Vec<String> },
    Denied { reason: String },
}

impl Message {
    /// The message as it goes on the wire, with the key order Bun writes.
    pub fn to_value(&self) -> Value {
        let session = |t: &str, id: &String, role: &Option<Role>| match role {
            Some(r) => json!({"t": t, "sessionId": id, "ruolo": r.as_str()}),
            None => json!({"t": t, "sessionId": id}),
        };
        match self {
            Message::Hello { installation_id, token } => {
                json!({"t": "hello", "v": PROTOCOL_VERSION, "installationId": installation_id, "token": token})
            }
            Message::GuestOpen { installation_id, share_ref } => {
                json!({"t": "guest-open", "v": PROTOCOL_VERSION, "installationId": installation_id, "shareRef": share_ref})
            }
            Message::ToGuest { to, payload } => json!({"t": "to-guest", "to": to, "payload": payload}),
            Message::ToHost { payload } => json!({"t": "to-host", "payload": payload}),
            Message::Ready { session_id: Some(s) } => json!({"t": "ready", "v": PROTOCOL_VERSION, "sessionId": s}),
            Message::Ready { session_id: None } => json!({"t": "ready", "v": PROTOCOL_VERSION}),
            Message::GuestJoined { session_id, role } => session("guest-joined", session_id, role),
            Message::GuestLeft { session_id, role } => session("guest-left", session_id, role),
            Message::Ping => json!({"t": "ping"}),
            Message::Pong => json!({"t": "pong"}),
            Message::ShareRefs { refs } => json!({"t": "share-refs", "refs": refs}),
            Message::Denied { reason } => json!({"t": "denied", "motivo": reason}),
        }
    }

    pub fn to_json(&self) -> String {
        self.to_value().to_string()
    }
}

fn text<'a>(m: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    m.get(k)?.as_str().filter(|s| !s.is_empty())
}

fn current_version(m: &Map<String, Value>) -> bool {
    m.get("v").and_then(Value::as_f64) == Some(PROTOCOL_VERSION as f64)
}

/// `leggiMessaggio`: strict recognition of an envelope. `None` means close.
pub fn read_message(raw: &Value) -> Option<Message> {
    let m = raw.as_object()?;
    let owned = |k: &str| text(m, k).map(str::to_owned);
    let payload = || m.get("payload")?.as_str().map(str::to_owned);
    match m.get("t")?.as_str()? {
        "hello" if current_version(m) => {
            Some(Message::Hello { installation_id: owned("installationId")?, token: owned("token")? })
        }
        "guest-open" if current_version(m) => {
            Some(Message::GuestOpen { installation_id: owned("installationId")?, share_ref: owned("shareRef")? })
        }
        "to-guest" => Some(Message::ToGuest { to: owned("to")?, payload: payload()? }),
        "to-host" => Some(Message::ToHost { payload: payload()? }),
        "ready" if current_version(m) => Some(Message::Ready { session_id: owned("sessionId") }),
        t @ ("guest-joined" | "guest-left") => {
            let session_id = owned("sessionId")?;
            // Absent is accepted (an older relay); present and unknown is not.
            let role = match m.get("ruolo") {
                None => None,
                Some(v) => Some(Role::parse(v.as_str()?)?),
            };
            Some(if t == "guest-joined" {
                Message::GuestJoined { session_id, role }
            } else {
                Message::GuestLeft { session_id, role }
            })
        }
        "ping" => Some(Message::Ping),
        "pong" => Some(Message::Pong),
        "share-refs" => {
            let list = m.get("refs")?.as_array()?;
            if list.len() > 500 {
                return None;
            }
            let mut seen = BTreeSet::new();
            let mut refs = Vec::new();
            for r in list {
                let r = r.as_str().filter(|r| !r.is_empty() && js::length(r) <= 128)?;
                if seen.insert(r) {
                    refs.push(r.to_owned());
                }
            }
            Some(Message::ShareRefs { refs })
        }
        "denied" => {
            let reason = m.get("motivo")?.as_str().filter(|r| DENIAL_REASONS.contains(r))?;
            Some(Message::Denied { reason: reason.to_owned() })
        }
        _ => None,
    }
}

/// `involucro`: what the relay may read of an envelope.
pub fn envelope(m: &Message) -> Value {
    let mut out = m.to_value();
    if let Some(o) = out.as_object_mut() {
        o.shift_remove("payload");
        o.shift_remove("token");
    }
    out
}

// ── The pipe ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Host,
    Guest,
}

pub fn side_of_stream(s: u64) -> Side {
    if s.is_multiple_of(2) {
        Side::Host
    } else {
        Side::Guest
    }
}

/// Even numbers for the machine, odd for the guest.
#[derive(Debug, Clone)]
pub struct StreamCounter(u64);

impl StreamCounter {
    pub fn new(side: Side) -> Self {
        StreamCounter(if side == Side::Host { 0 } else { 1 })
    }

    #[allow(clippy::should_implement_trait)] // Not an iterator: it never ends.
    pub fn next(&mut self) -> u64 {
        let v = self.0;
        self.0 += 2;
        v
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Encoding {
    /// Text as it is.
    Text,
    /// Bytes as base64url.
    Binary,
}

impl Encoding {
    pub fn as_str(self) -> &'static str {
        match self {
            Encoding::Text => "u",
            Encoding::Binary => "b",
        }
    }

    fn parse(v: Option<&Value>) -> Option<Self> {
        match v?.as_str()? {
            "u" => Some(Encoding::Text),
            "b" => Some(Encoding::Binary),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    Aborted,
    BadFrame,
    Overflow,
    TooManyStreams,
}

impl Reason {
    pub fn as_str(self) -> &'static str {
        match self {
            Reason::Aborted => "aborted",
            Reason::BadFrame => "bad-frame",
            Reason::Overflow => "overflow",
            Reason::TooManyStreams => "too-many-streams",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        [Reason::Aborted, Reason::BadFrame, Reason::Overflow, Reason::TooManyStreams]
            .into_iter()
            .find(|r| r.as_str() == s)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Frame {
    Open { s: u64, k: String, h: Option<String>, data: Option<(Encoding, String)>, fin: bool, channel: bool },
    Data { s: u64, n: u64, e: Encoding, d: String, fin: bool, end_of_message: bool },
    Reset { s: u64, reason: Reason },
    Credit { s: u64, c: u64 },
}

impl Frame {
    pub fn stream(&self) -> u64 {
        match self {
            Frame::Open { s, .. } | Frame::Data { s, .. } | Frame::Reset { s, .. } | Frame::Credit { s, .. } => *s,
        }
    }

    pub fn to_value(&self) -> Value {
        let mut o = Map::new();
        let mut put = |k: &str, v: Value| {
            o.insert(k.into(), v);
        };
        match self {
            Frame::Open { s, k, h, data, fin, channel } => {
                put("f", "open".into());
                put("s", (*s).into());
                put("n", 0.into());
                put("k", k.as_str().into());
                if let Some(h) = h {
                    put("h", h.as_str().into());
                }
                if let Some((e, d)) = data {
                    put("e", e.as_str().into());
                    put("d", d.as_str().into());
                }
                if *fin {
                    put("fin", true.into());
                }
                if *channel {
                    put("c", true.into());
                }
            }
            Frame::Data { s, n, e, d, fin, end_of_message } => {
                put("f", "data".into());
                put("s", (*s).into());
                put("n", (*n).into());
                put("e", e.as_str().into());
                put("d", d.as_str().into());
                if *fin {
                    put("fin", true.into());
                }
                if *end_of_message {
                    put("m", true.into());
                }
            }
            Frame::Reset { s, reason } => {
                put("f", "reset".into());
                put("s", (*s).into());
                put("motivo", reason.as_str().into());
            }
            Frame::Credit { s, c } => {
                put("f", "credit".into());
                put("s", (*s).into());
                put("c", (*c).into());
            }
        }
        Value::Object(o)
    }

    /// `scriviFrame`.
    pub fn to_json(&self) -> String {
        self.to_value().to_string()
    }
}

/// A flag that is either absent or literally `true`.
fn flag(m: &Map<String, Value>, k: &str) -> Option<bool> {
    match m.get(k) {
        None => Some(false),
        Some(Value::Bool(true)) => Some(true),
        Some(_) => None,
    }
}

/// `leggiFrame`: strict recognition of a pipe frame.
pub fn read_frame(raw: &Value) -> Option<Frame> {
    let m = raw.as_object()?;
    let s = js::safe_unsigned(m.get("s"))?;
    match m.get("f")?.as_str()? {
        "open" => {
            if m.get("n").and_then(Value::as_f64) != Some(0.0) {
                return None;
            }
            let k = text(m, "k")?;
            let h = match m.get("h") {
                None => None,
                Some(v) => Some(v.as_str()?.to_owned()),
            };
            let (fin, channel, end) = (flag(m, "fin")?, flag(m, "c")?, flag(m, "m")?);
            // Data and encoding come together or not at all.
            let data = match (m.get("d"), m.get("e")) {
                (None, None) => None,
                (Some(d), e @ Some(_)) => {
                    let d = d.as_str()?;
                    let e = Encoding::parse(e)?;
                    if js::length(d) > DATA_MAX {
                        return None;
                    }
                    Some((e, d.to_owned()))
                }
                _ => return None,
            };
            // A channel is born empty and open; messages exist only on channels.
            if channel && (data.is_some() || fin || end) || !channel && end {
                return None;
            }
            Some(Frame::Open { s, k: k.to_owned(), h, data, fin, channel })
        }
        "data" => {
            let n = js::safe_unsigned(m.get("n")).filter(|n| *n >= 1)?;
            let d = m.get("d")?.as_str()?;
            let e = Encoding::parse(m.get("e"))?;
            if js::length(d) > DATA_MAX {
                return None;
            }
            let (fin, end_of_message) = (flag(m, "fin")?, flag(m, "m")?);
            if fin && end_of_message {
                return None;
            }
            Some(Frame::Data { s, n, e, d: d.to_owned(), fin, end_of_message })
        }
        "reset" => Some(Frame::Reset { s, reason: Reason::parse(m.get("motivo")?.as_str()?)? }),
        "credit" => {
            let c = js::safe_unsigned(m.get("c")).filter(|c| *c > 0)?;
            Some(Frame::Credit { s, c })
        }
        _ => None,
    }
}

/// `leggiFramePayload`.
pub fn read_frame_payload(payload: &str) -> Option<Frame> {
    read_frame(&js::parse(payload)?)
}

// ── base64url ───────────────────────────────────────────────────────────────

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

pub fn to_base64url(b: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
}

/// `daBase64url`: strict alphabet, trailing bits ignored.
pub fn from_base64url(s: &str) -> Option<Vec<u8>> {
    let n = js::length(s);
    if n % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(n * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in s.bytes() {
        let v = ALPHABET.iter().position(|a| *a == c)? as u32;
        acc = (acc << 6 | v) & 0xff_ffff;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Some(out)
}

// ── Splitting ───────────────────────────────────────────────────────────────

/// `dividiTesto`: pieces of at most `max` UTF-8 bytes, never cutting a
/// character; one that does not fit in `max` is emitted whole.
pub fn split_text(text: &str, max: usize) -> Vec<String> {
    if text.is_empty() {
        return Vec::new();
    }
    if text.len() <= max {
        return vec![text.to_owned()];
    }
    let step = max.max(1);
    let mut out = Vec::new();
    let mut i = 0;
    while i < text.len() {
        let mut end = i.saturating_add(step).min(text.len());
        while end > i && !text.is_char_boundary(end) {
            end -= 1;
        }
        if end == i {
            end = i + 1;
            while !text.is_char_boundary(end) {
                end += 1;
            }
        }
        out.push(text[i..end].to_owned());
        i = end;
    }
    out
}

/// `dividiBinario`: pieces already encoded, each one decodable alone.
pub fn split_binary(b: &[u8], max: usize) -> Vec<String> {
    b.chunks(max.max(1)).map(to_base64url).collect()
}

/// A payload: text or bytes, the two shapes a socket message can take.
#[derive(Debug, Clone, PartialEq)]
pub enum Data {
    Text(String),
    Binary(Vec<u8>),
}

impl Data {
    pub fn len(&self) -> usize {
        match self {
            Data::Text(s) => s.len(),
            Data::Binary(b) => b.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn encoding(&self) -> Encoding {
        match self {
            Data::Text(_) => Encoding::Text,
            Data::Binary(_) => Encoding::Binary,
        }
    }

    fn split(&self, max: usize) -> Vec<String> {
        match self {
            Data::Text(s) => split_text(s, max),
            Data::Binary(b) => split_binary(b, max),
        }
    }
}

/// `componiStream`: every frame of a stream, `fin` included.
pub fn compose_stream(s: u64, k: &str, h: Option<&str>, data: Option<&Data>, max: usize) -> Vec<Frame> {
    let pieces = data.map(|d| d.split(max)).unwrap_or_default();
    let e = data.map_or(Encoding::Binary, Data::encoding);
    let count = pieces.len();
    let mut pieces = pieces.into_iter();
    let mut frames = vec![Frame::Open {
        s,
        k: k.to_owned(),
        h: h.map(str::to_owned),
        data: pieces.next().map(|d| (e, d)),
        fin: count <= 1,
        channel: false,
    }];
    for (i, d) in pieces.enumerate() {
        let n = i as u64 + 1;
        frames.push(Frame::Data { s, n, e, d, fin: n as usize == count - 1, end_of_message: false });
    }
    frames
}

// ── Reassembling ────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    Open { s: u64, k: String, h: Option<String>, channel: bool },
    Partial { s: u64, bytes: usize },
    Complete { s: u64, k: String, h: Option<String>, data: Data },
    Message { s: u64, k: String, data: Data, bytes: usize },
    Credit { s: u64, c: u64 },
    Closed { s: u64, reason: Reason },
    Error { s: u64, reason: Reason },
}

struct Stream {
    k: String,
    h: Option<String>,
    channel: bool,
    e: Option<Encoding>,
    next: u64,
    bytes: usize,
    text: String,
    binary: Vec<u8>,
}

impl Stream {
    fn push(&mut self, e: Encoding, d: &str, max: usize) -> Result<(), Reason> {
        if self.e.is_some_and(|x| x != e) {
            return Err(Reason::BadFrame);
        }
        self.e = Some(e);
        match e {
            Encoding::Text => {
                if self.bytes + d.len() > max {
                    return Err(Reason::Overflow);
                }
                self.bytes += d.len();
                self.text.push_str(d);
            }
            Encoding::Binary => {
                let b = from_base64url(d).ok_or(Reason::BadFrame)?;
                if self.bytes + b.len() > max {
                    return Err(Reason::Overflow);
                }
                self.bytes += b.len();
                self.binary.extend_from_slice(&b);
            }
        }
        Ok(())
    }

    fn take_data(&mut self) -> Data {
        if self.e == Some(Encoding::Binary) {
            Data::Binary(std::mem::take(&mut self.binary))
        } else {
            Data::Text(std::mem::take(&mut self.text))
        }
    }
}

/// `creaRiassemblatore`: puts back together the streams of one remote end.
pub struct Reassembler {
    remote: Side,
    max_streams: usize,
    max_bytes: usize,
    open: HashMap<u64, Stream>,
    /// Highest remote number seen: enough to refuse a reused one.
    highest: Option<u64>,
}

impl Reassembler {
    pub fn new(remote: Side) -> Self {
        Self::with_limits(remote, 64, 16 * 1024 * 1024)
    }

    pub fn with_limits(remote: Side, max_streams: usize, max_bytes: usize) -> Self {
        Reassembler { remote, max_streams, max_bytes, open: HashMap::new(), highest: None }
    }

    pub fn open_count(&self) -> usize {
        self.open.len()
    }

    pub fn forget(&mut self, s: u64) {
        self.open.remove(&s);
    }

    fn fail(&mut self, s: u64, reason: Reason) -> Outcome {
        self.open.remove(&s);
        Outcome::Error { s, reason }
    }

    pub fn receive(&mut self, f: &Frame) -> Outcome {
        let s = f.stream();
        let remote = side_of_stream(s) == self.remote;
        match f {
            Frame::Reset { reason, .. } => {
                self.open.remove(&s);
                if remote && self.highest.is_none_or(|h| s > h) {
                    self.highest = Some(s);
                }
                Outcome::Closed { s, reason: *reason }
            }
            // Credit walks against the data: it names a stream of this end.
            Frame::Credit { c, .. } => {
                if remote {
                    self.fail(s, Reason::BadFrame)
                } else {
                    Outcome::Credit { s, c: *c }
                }
            }
            _ if !remote => self.fail(s, Reason::BadFrame),
            Frame::Open { k, h, data, fin, channel, .. } => {
                if self.open.contains_key(&s) || self.highest.is_some_and(|m| s <= m) {
                    return self.fail(s, Reason::BadFrame);
                }
                self.highest = Some(s);
                if self.open.len() >= self.max_streams {
                    return self.fail(s, Reason::TooManyStreams);
                }
                let mut st = Stream {
                    k: k.clone(),
                    h: h.clone(),
                    channel: *channel,
                    e: None,
                    next: 1,
                    bytes: 0,
                    text: String::new(),
                    binary: Vec::new(),
                };
                if *channel {
                    if data.is_some() || *fin {
                        return self.fail(s, Reason::BadFrame);
                    }
                    self.open.insert(s, st);
                    return Outcome::Open { s, k: k.clone(), h: h.clone(), channel: true };
                }
                if let Some((e, d)) = data {
                    if let Err(reason) = st.push(*e, d, self.max_bytes) {
                        return self.fail(s, reason);
                    }
                }
                if *fin {
                    let data = st.take_data();
                    return Outcome::Complete { s, k: st.k, h: st.h, data };
                }
                self.open.insert(s, st);
                Outcome::Open { s, k: k.clone(), h: h.clone(), channel: false }
            }
            Frame::Data { n, e, d, fin, end_of_message, .. } => {
                let max = self.max_bytes;
                let Some(st) = self.open.get_mut(&s) else {
                    return self.fail(s, Reason::BadFrame);
                };
                if *n != st.next || (if st.channel { *fin } else { *end_of_message }) {
                    return self.fail(s, Reason::BadFrame);
                }
                st.next += 1;
                if let Err(reason) = st.push(*e, d, max) {
                    return self.fail(s, reason);
                }
                if st.channel {
                    if !*end_of_message {
                        return Outcome::Partial { s, bytes: st.bytes };
                    }
                    let (k, bytes, data) = (st.k.clone(), st.bytes, st.take_data());
                    st.e = None;
                    st.bytes = 0;
                    return Outcome::Message { s, k, data, bytes };
                }
                if !*fin {
                    return Outcome::Partial { s, bytes: st.bytes };
                }
                let Some(mut st) = self.open.remove(&s) else {
                    return self.fail(s, Reason::BadFrame);
                };
                let data = st.take_data();
                Outcome::Complete { s, k: st.k, h: st.h, data }
            }
        }
    }
}

// ── The writing end of a channel ────────────────────────────────────────────

/// What a message costs in credit: its bytes plus one. Both ends use this.
pub fn message_cost(bytes: usize) -> u64 {
    bytes as u64 + 1
}

/// `ricaricaPer`.
pub fn credit_for(s: u64, bytes: usize) -> Frame {
    Frame::Credit { s, c: message_cost(bytes) }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sent {
    Sent,
    Queued,
    TooMuch,
}

impl Sent {
    pub fn as_str(self) -> &'static str {
        match self {
            Sent::Sent => "inviato",
            Sent::Queued => "in-coda",
            Sent::TooMuch => "troppo",
        }
    }
}

/// `creaCapoCanale`. Frames are appended to `out`; the `scorre` callback of Bun
/// is [`ChannelWriter::flowing`], read after a call.
pub struct ChannelWriter {
    s: u64,
    max: usize,
    backlog_max: usize,
    credit: i64,
    n: u64,
    opened: bool,
    closed: bool,
    queue: VecDeque<Data>,
    queued_bytes: usize,
}

impl ChannelWriter {
    pub fn new(s: u64, max: usize, credit: i64, backlog_max: usize) -> Self {
        ChannelWriter {
            s,
            max,
            backlog_max,
            credit,
            n: 0,
            opened: false,
            closed: false,
            queue: VecDeque::new(),
            queued_bytes: 0,
        }
    }

    pub fn open(&mut self, k: &str, h: Option<&str>, out: &mut Vec<Frame>) {
        if self.opened || self.closed {
            return;
        }
        self.opened = true;
        out.push(Frame::Open {
            s: self.s,
            k: k.to_owned(),
            h: h.map(str::to_owned),
            data: None,
            fin: false,
            channel: true,
        });
    }

    fn emit(&mut self, d: &Data, out: &mut Vec<Frame>) {
        let e = d.encoding();
        let mut pieces = d.split(self.max);
        // An empty message is legal and must stay distinct from no message.
        if pieces.is_empty() {
            pieces.push(String::new());
        }
        // May go below zero: a message larger than the window is sent whole.
        self.credit = self.credit.saturating_sub(message_cost(d.len()) as i64);
        let count = pieces.len();
        for (i, piece) in pieces.into_iter().enumerate() {
            self.n += 1;
            out.push(Frame::Data { s: self.s, n: self.n, e, d: piece, fin: false, end_of_message: i + 1 == count });
        }
    }

    pub fn send(&mut self, d: Data, out: &mut Vec<Frame>) -> Sent {
        if self.closed {
            return Sent::TooMuch;
        }
        if self.credit > 0 && self.queue.is_empty() {
            self.emit(&d, out);
            return Sent::Sent;
        }
        if self.queued_bytes + d.len() > self.backlog_max {
            return Sent::TooMuch;
        }
        self.queued_bytes += d.len();
        self.queue.push_back(d);
        Sent::Queued
    }

    pub fn reload(&mut self, c: u64, out: &mut Vec<Frame>) {
        if self.closed || c == 0 {
            return;
        }
        self.credit = self.credit.saturating_add(c.min(i64::MAX as u64) as i64);
        while self.credit > 0 {
            let Some(d) = self.queue.pop_front() else { break };
            self.queued_bytes -= d.len();
            self.emit(&d, out);
        }
    }

    pub fn close(&mut self, reason: Reason, out: &mut Vec<Frame>) {
        if self.closed {
            return;
        }
        self.closed = true;
        self.queue.clear();
        self.queued_bytes = 0;
        out.push(Frame::Reset { s: self.s, reason });
    }

    pub fn credit(&self) -> i64 {
        self.credit
    }
    pub fn queued(&self) -> usize {
        self.queue.len()
    }
    pub fn queued_bytes(&self) -> usize {
        self.queued_bytes
    }
    pub fn flowing(&self) -> bool {
        self.credit > 0
    }
    pub fn is_closed(&self) -> bool {
        self.closed
    }
}
