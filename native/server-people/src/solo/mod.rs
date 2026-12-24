//! The server without Bun: every route of `auth.ts`, `account.ts`, `people.ts`
//! and `profile.ts` that [`crate::handle`] leaves to Bun, answered here.
//!
//! This process is the one writer, so the connection handed in is writable for
//! anything but a GET. What a route asks of the rest of the server (frames,
//! sockets, the primary role, running agents) leaves as an [`Effect`].

pub mod agent_start;
mod access;
pub mod account;
pub mod github;
pub mod pairing;
pub mod share;

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

pub use pairing::Pairing;

/// One request, as the gate judged it.
#[derive(Debug, Clone, Default)]
pub struct Ask {
    pub method: String,
    /// Still percent-encoded.
    pub path: String,
    pub query: Option<String>,
    pub cookie: Option<String>,
    pub user_agent: Option<String>,
    /// `x-topics-machine-id` and `x-topics-primary-epoch`.
    pub machine_id: Option<String>,
    pub epoch: Option<String>,
    pub ip: Option<String>,
    pub device_id: Option<String>,
    /// The gate's role of the caller: `Some(false)` is a guest, `None` a path with no identity.
    pub owner: Option<bool>,
    /// Loopback peer on the main door.
    pub loopback: bool,
    /// The public connection speaks TLS: session cookies are `Secure`.
    pub secure: bool,
    /// The parsed body; `None` when it is not JSON (`readJSON` gives `null`).
    pub body: Option<Value>,
}

/// What comes from the process.
pub struct Here<'a> {
    pub now_ms: i64,
    pub pairing: &'a Pairing,
    /// The relay as this installation presents itself; `base_url` already passed the licence.
    pub relay_base_url: Option<&'a str>,
    pub relay_id: &'a str,
    pub relay_connected: bool,
    /// The licence's answer to "one more person in a group of this many".
    pub seat: &'a dyn Fn(i64) -> Value,
    /// Has this device a live socket now?
    pub connected: &'a dyn Fn(&str) -> bool,
    /// The primary that paired this server: (device id, machine id).
    pub channel: Option<(String, String)>,
    /// A fresh key for a share link.
    pub share_key: &'a dyn Fn() -> Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Effect {
    /// A frame for every client.
    Publish(Value),
    ToDevice(String, Value),
    CloseDevice(String),
    /// A pairing made this server listen to that primary.
    RecordChannel { device_id: String, machine_id: String, epoch: Option<i64> },
}

#[derive(Debug, Clone, PartialEq)]
pub struct Done {
    pub status: u16,
    pub body: Value,
    /// `ctx.json` of Bun sends `Cache-Control: no-store`; hand-built responses and errors do not.
    pub no_store: bool,
    pub set_cookie: Option<String>,
    pub effects: Vec<Effect>,
}

impl Done {
    pub fn json(status: u16, body: Value) -> Self {
        Self { status, body, no_store: true, set_cookie: None, effects: Vec::new() }
    }

    pub fn ok(body: Value) -> Self {
        Self::json(200, body)
    }

    /// `ctx.json({ error: code }, status)`.
    pub fn refuse(status: u16, code: &str) -> Self {
        Self::json(status, json!({ "error": code }))
    }

    /// `ctx.errorResponse`.
    pub fn error(status: u16, message: &str) -> Self {
        Self { no_store: false, ..Self::refuse(status, message) }
    }

    pub fn with(mut self, effect: Effect) -> Self {
        self.effects.push(effect);
        self
    }
}

/// The routes this module writes. `None`: not one of them.
pub fn handle(db: &Connection, here: &Here, ask: &Ask) -> Option<Done> {
    let path = ask.path.as_str();
    if path.starts_with("/api/auth/") {
        return access::route(db, here, ask).or_else(|| share::route(db, here, ask));
    }
    if path.starts_with("/api/people") || path == "/api/friendships" {
        return access::people(db, here, ask);
    }
    None
}

/// `decodeURIComponent` of what follows `prefix`; the error is Bun's 500.
pub(crate) fn tail(path: &str, prefix: &str) -> Result<String, Done> {
    crate::js::decode_uri_component(path.strip_prefix(prefix).unwrap_or("")).ok_or_else(|| Done::error(500, "Internal Server Error"))
}

/// A field of the body; only an object has one.
pub(crate) fn field<'a>(body: &'a Option<Value>, key: &str) -> Option<&'a Value> {
    body.as_ref().and_then(Value::as_object).and_then(|o| o.get(key))
}

/// `typeof v === "string"`.
pub(crate) fn text<'a>(body: &'a Option<Value>, key: &str) -> Option<&'a str> {
    field(body, key).and_then(Value::as_str)
}

/// `String.prototype.trim`.
pub(crate) fn trim(s: &str) -> &str {
    s.trim_matches(crate::js::is_space)
}

/// `trim().slice(0, max)`.
pub(crate) fn cut(s: &str, max: usize) -> String {
    crate::js::slice_units(trim(s), max)
}

pub(crate) fn random_bytes<const N: usize>() -> Result<[u8; N], Done> {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).map_err(|_| Done::error(500, "Internal Server Error"))?;
    Ok(bytes)
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// `crypto.randomUUID()`.
pub(crate) fn uuid() -> Result<String, Done> {
    let mut b = random_bytes::<16>()?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = hex(&b);
    Ok(format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..]))
}

/// `crypto.randomUUID().replace(/-/g, "")`.
pub(crate) fn short_uuid() -> Result<String, Done> {
    Ok(uuid()?.replace('-', ""))
}
