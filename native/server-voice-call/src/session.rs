//! The connection to Gemini Live (`GeminiSession` and `sayOnce` of
//! `gemini.ts`): it hooks back onto the same session when Google closes it, as a
//! state machine. The host owns the WebSocket and the timers and reports what
//! happens; every call returns what the host has to do and what the call hears.

use crate::gemini::{self, Cmd, GeminiEvent, VoiceOptions};
use serde_json::Value;

pub const LIVE_URL: &str = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
/// A socket not open within this is closed and tried again.
pub const OPEN_TIMEOUT_MS: u64 = 10_000;
/// `sayOnce` gives up after this.
pub const SAY_TIMEOUT_MS: u64 = 20_000;

/// The address of the session; it carries the key, so it is never logged.
pub fn live_url(key: &str) -> String {
    let mut url = format!("{LIVE_URL}?key=");
    // `encodeURIComponent`
    for b in key.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            url.push(char::from(b));
        } else {
            url.push_str(&format!("%{b:02X}"));
        }
    }
    url
}

/// One WebSocket, already connecting.
// a failed send or connect carries nothing: the error would hold the address, which holds the key
#[allow(clippy::result_unit_err)]
pub trait LiveSocket {
    fn send(&mut self, data: &str) -> Result<(), ()>;
    fn close(&mut self);
    fn is_open(&self) -> bool;
}

/// Opens a socket to `url`; the host reports its events with the given `conn` number.
#[allow(clippy::result_unit_err)]
pub trait Connector {
    type Socket: LiveSocket;
    fn connect(&mut self, url: &str, conn: u64) -> Result<Self::Socket, ()>;
}

#[derive(Debug, Clone, PartialEq)]
pub enum Effect {
    /// for the call
    Event(GeminiEvent),
    /// call `open_timeout(conn)` after `OPEN_TIMEOUT_MS`
    ArmOpenTimer { conn: u64 },
    /// call `reconnect()` after this long
    Retry { delay_ms: u64 },
    /// a line of the server's log, never with the key
    Note(String),
}

#[derive(Debug, Clone, Default)]
pub struct SessionOptions {
    pub key: String,
    pub model: String,
    pub system: String,
    pub tools: Value,
    pub speaks_while_thinking: bool,
    pub voice: VoiceOptions,
}

/// Keeps a session alive until `close()`. Text and tool responses sent while
/// reconnecting wait; the audio of those moments is dropped.
pub struct LiveSession<C: Connector> {
    o: SessionOptions,
    connector: C,
    ws: Option<C::Socket>,
    conn: u64,
    ready: bool,
    closed: bool,
    handle: Option<String>,
    waiting: Vec<Cmd>,
    failures: u32,
    ever_ready: bool,
    go_away: bool,
    why: String,
    done: bool,
}

const NOT_CONNECTED: &str = "connessione non riuscita";

impl<C: Connector> LiveSession<C> {
    pub fn new(o: SessionOptions, connector: C) -> (Self, Vec<Effect>) {
        let mut s = Self {
            o,
            connector,
            ws: None,
            conn: 0,
            ready: false,
            closed: false,
            handle: None,
            waiting: Vec::new(),
            failures: 0,
            ever_ready: false,
            go_away: false,
            why: NOT_CONNECTED.into(),
            done: false,
        };
        let effects = s.reconnect();
        (s, effects)
    }

    pub fn connector(&self) -> &C {
        &self.connector
    }

    pub fn send(&mut self, c: Cmd) {
        if self.closed {
            return;
        }
        let speaks = self.o.speaks_while_thinking;
        match self.ws.as_mut() {
            Some(ws) if self.ready && ws.is_open() => {
                if ws.send(&c.to_wire(speaks).to_string()).is_err() && c.is_queued() {
                    self.waiting.insert(0, c);
                }
            }
            _ => {
                if c.is_queued() {
                    self.waiting.push(c);
                }
            }
        }
    }

    /// Whoever opened the session has left it.
    pub fn close(&mut self) {
        if self.closed {
            return;
        }
        self.closed = true;
        if let Some(ws) = self.ws.as_mut() {
            ws.close();
        }
    }

    pub fn reconnect(&mut self) -> Vec<Effect> {
        if self.closed {
            return Vec::new();
        }
        self.conn += 1;
        self.ready = false;
        self.go_away = false;
        self.why = NOT_CONNECTED.into();
        self.done = false;
        match self.connector.connect(&live_url(&self.o.key), self.conn) {
            Ok(ws) => {
                self.ws = Some(ws);
                vec![Effect::ArmOpenTimer { conn: self.conn }]
            }
            // the error carries the address, which carries the key: only its kind is kept
            Err(()) => self.retry(NOT_CONNECTED.into(), false),
        }
    }

    pub fn open_timeout(&mut self, conn: u64) -> Vec<Effect> {
        if conn != self.conn || self.done {
            return Vec::new();
        }
        if let Some(ws) = self.ws.as_mut().filter(|ws| !ws.is_open()) {
            self.why = "gemini non risponde in 10 s".into();
            ws.close();
            return self.finish();
        }
        Vec::new()
    }

    pub fn socket_open(&mut self, conn: u64) -> Vec<Effect> {
        if conn != self.conn {
            return Vec::new();
        }
        let hello = gemini::setup(&self.o.model, &self.o.system, &self.o.tools, self.handle.as_deref(), &self.o.voice).to_string();
        if self.ws.as_mut().is_some_and(|ws| ws.send(&hello).is_err()) {
            self.why = "invio fallito".into();
            return self.finish();
        }
        Vec::new()
    }

    /// A frame of the server, text or binary with the JSON inside.
    pub fn socket_message(&mut self, conn: u64, data: &[u8]) -> Vec<Effect> {
        if conn != self.conn || self.done {
            return Vec::new();
        }
        let p = gemini::parse(&String::from_utf8_lossy(data));
        let mut out = Vec::new();
        if p.handle.is_some() {
            self.handle = p.handle;
        }
        if p.setup_complete {
            self.ready = true;
            self.failures = 0;
            out.push(Effect::Event(GeminiEvent::Ready { resumed: self.ever_ready }));
            self.ever_ready = true;
        }
        self.go_away |= p.go_away;
        let turn_over = p.events.contains(&GeminiEvent::TurnComplete);
        out.extend(p.events.into_iter().map(Effect::Event));
        // Google closes soon: reconnect as soon as the turn in progress ends
        if self.go_away && turn_over {
            self.why = "goAway".into();
            if let Some(ws) = self.ws.as_mut() {
                ws.close();
            }
            out.extend(self.finish());
        }
        out
    }

    /// Sends what waited for the session: the host calls it after handing the
    /// `Ready` event of a message to the call.
    pub fn flush_waiting(&mut self) {
        let speaks = self.o.speaks_while_thinking;
        if let Some(ws) = self.ws.as_mut().filter(|_| self.ready) {
            for c in std::mem::take(&mut self.waiting) {
                let _ = ws.send(&c.to_wire(speaks).to_string());
            }
        }
    }

    pub fn socket_error(&mut self, conn: u64) {
        if conn == self.conn {
            self.why = "errore del WebSocket".into();
        }
    }

    /// `code` 0 = no close code.
    pub fn socket_closed(&mut self, conn: u64, code: u16, reason: &str) -> Vec<Effect> {
        // Google no longer has that session: resuming it would fail at every attempt
        // (also when the word comes from a socket already left behind)
        let lower = reason.to_lowercase();
        if code == 1008 && (lower.contains("session not found") || lower.contains("expired")) {
            self.handle = None;
        }
        if conn != self.conn {
            return Vec::new();
        }
        if self.why != "goAway" {
            self.why = if code != 0 { crate::js::trim(&format!("chiusa {code}: {reason}")).to_string() } else { "chiusa".into() };
        }
        self.finish()
    }

    fn finish(&mut self) -> Vec<Effect> {
        if self.done {
            return Vec::new();
        }
        self.done = true;
        self.ready = false;
        if self.closed {
            return Vec::new();
        }
        self.retry(self.why.clone(), self.go_away)
    }

    /// Four attempts in a row without a ready session and the call closes.
    fn retry(&mut self, why: String, go_away: bool) -> Vec<Effect> {
        if !go_away {
            self.failures += 1;
        }
        if self.failures > 3 {
            self.closed = true;
            return vec![Effect::Event(GeminiEvent::Gone { why })];
        }
        let same = if self.handle.is_some() { ", stessa sessione" } else { "" };
        vec![
            Effect::Note(format!("voce: gemini si riaggancia ({why}){same}")),
            Effect::Retry { delay_ms: 300 * u64::from(self.failures) },
        ]
    }
}

/// Makes Gemini say a fixed phrase and collects its audio at 24 kHz: used for
/// the fillers. The host owns the socket and the `SAY_TIMEOUT_MS` timer.
pub struct SayOnce {
    line: String,
    setup: Value,
    chunks: Vec<i16>,
}

pub enum SayStep {
    Wait,
    Send(String),
    /// close the socket; `None` = no audio
    Done(Option<Vec<i16>>),
}

impl SayOnce {
    pub fn new(model: &str, voice: &VoiceOptions, line: &str) -> Self {
        let system = "Ripeti esattamente il testo che ricevi, in italiano, con il tono di chi riflette un istante al telefono. Nient'altro.";
        Self { line: line.to_string(), setup: gemini::setup(model, system, &Value::Array(Vec::new()), None, voice), chunks: Vec::new() }
    }

    /// What to send when the socket opens.
    pub fn hello(&self) -> String {
        self.setup.to_string()
    }

    pub fn message(&mut self, data: &[u8]) -> Vec<SayStep> {
        let p = gemini::parse(&String::from_utf8_lossy(data));
        let mut out = Vec::new();
        if p.setup_complete {
            out.push(SayStep::Send(gemini::text(&self.line).to_string()));
        }
        for e in p.events {
            match e {
                GeminiEvent::Audio(pcm) => self.chunks.extend(pcm),
                GeminiEvent::GenerationDone | GeminiEvent::TurnComplete => {
                    out.push(SayStep::Done((!self.chunks.is_empty()).then(|| std::mem::take(&mut self.chunks))));
                    return out;
                }
                _ => {}
            }
        }
        if out.is_empty() {
            out.push(SayStep::Wait);
        }
        out
    }
}
