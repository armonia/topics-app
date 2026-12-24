//! `server/services/mac-bridge-relay.ts`: a cloud session reads an allowlisted
//! file of this computer through a relay. Off unless every switch is on. The
//! tokens and the path rules are the bridge's ([`super::ports::BridgeRules`]).

use std::collections::HashMap;
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::Sha256;
use topics_server_core::js;
use tungstenite::client::IntoClientRequest;
use tungstenite::Message;

use super::jsx::{self, Env};
use super::ports::{AuditLine, BridgeRules};

pub const RELAY_KEY_TTL_MS: i64 = 2 * 3_600_000;
pub const RELAY_MAX_BYTES_PER_CARD: u64 = 8 * 1024 * 1024;
pub const RELAY_MAX_REQUESTS_PER_CARD: u64 = 200;

pub struct Switches {
    pub on: bool,
    pub url: Option<String>,
    pub secret: Option<String>,
}

pub fn relay_switches(env: &Env) -> Switches {
    let read = |k: &str| env.get(k).map(|v| jsx::trim(v).to_string()).filter(|v| !v.is_empty());
    let (url, secret) = (read("TOPICS_MAC_BRIDGE_RELAY_URL"), read("TOPICS_MAC_BRIDGE_RELAY_SECRET"));
    let flag = |k: &str| env.get(k).is_some_and(|v| v == "1");
    let on = flag("TOPICS_MAC_BRIDGE") && flag("TOPICS_MAC_BRIDGE_RELAY") && url.is_some() && secret.is_some();
    Switches { on, url, secret }
}

#[derive(Clone)]
pub struct RelayBridge {
    pub enabled: bool,
    pub secret: Vec<u8>,
    pub max_file_bytes: u64,
}

/// By hand: the secret never reaches a log or a panic message.
impl std::fmt::Debug for RelayBridge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayBridge").field("enabled", &self.enabled).field("max_file_bytes", &self.max_file_bytes).finish_non_exhaustive()
    }
}

#[derive(Clone, Deserialize)]
pub struct RelayAsk {
    pub id: String,
    pub key: String,
    pub tool: String,
    #[serde(default)]
    pub args: Map<String, Value>,
}

/// By hand: the card's key is a credential.
impl std::fmt::Debug for RelayAsk {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayAsk").field("id", &self.id).field("tool", &self.tool).field("args", &self.args).finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct RelayAnswer {
    pub id: String,
    pub status: u16,
    pub body: String,
}

/// Relay keys are signed with a derived secret, so a launch token is no key.
pub fn relay_secret(main: &[u8], run_nonce: &str) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(main).expect("HMAC takes any key length");
    mac.update(format!("mac-bridge-relay-key:{run_nonce}").as_bytes());
    mac.finalize().into_bytes().to_vec()
}

pub struct RelayReader {
    bridge: RelayBridge,
    pub max_bytes: u64,
    pub max_requests: u64,
    used: HashMap<String, (u64, u64)>,
    killed: bool,
    /// The nonce of each card's current run.
    run_nonce: HashMap<String, String>,
}

impl RelayReader {
    pub fn new(bridge: RelayBridge) -> Self {
        RelayReader { bridge, max_bytes: RELAY_MAX_BYTES_PER_CARD, max_requests: RELAY_MAX_REQUESTS_PER_CARD, used: HashMap::new(), killed: false, run_nonce: HashMap::new() }
    }

    /// A key for one card's session: the session's end or 2 hours, whichever first.
    pub fn issue_key(&mut self, rules: &dyn BridgeRules, card: &str, session_ends_at: Option<i64>) -> Result<String, String> {
        let now = rules.now_ms();
        let cap = now + RELAY_KEY_TTL_MS;
        let nonce = rules.random_hex(16)?;
        let secret = relay_secret(&self.bridge.secret, &nonce);
        self.run_nonce.insert(card.into(), nonce);
        Ok(rules.issue_card_token(&secret, RELAY_KEY_TTL_MS, card, now, session_ends_at.map_or(cap, |end| cap.min(end))))
    }

    pub fn end_run(&mut self, card: &str) {
        self.run_nonce.remove(card);
    }

    pub fn kill(&mut self) {
        self.killed = true;
    }

    pub fn answer(&mut self, rules: &dyn BridgeRules, ask: &RelayAsk) -> RelayAnswer {
        let reply = |status: u16, body: &str| RelayAnswer { id: ask.id.clone(), status, body: body.into() };
        if self.killed || !self.bridge.enabled {
            return reply(503, "bridge off");
        }
        let Some(card) = rules.card_of_token(&ask.key).filter(|c| !c.is_empty()) else { return reply(401, "malformed key") };
        let Some(nonce) = self.run_nonce.get(&card) else { return reply(401, "no run for this key") };
        let secret = relay_secret(&self.bridge.secret, nonce);
        let audit = |action: &'static str, target: &str, bytes: u64, reason: Option<&str>| {
            rules.audit(AuditLine { card_id: card.clone(), action, target: target.into(), bytes, reason: reason.map(str::to_string) });
        };
        if let Err((status, reason)) = rules.verify_card_token(&secret, RELAY_KEY_TTL_MS, &ask.key, &card, rules.now_ms()) {
            if status == 401 {
                // A bad signature names a card nobody proved: it writes to no thread.
                if reason != "malformed token" && reason != "bad signature" {
                    audit("refused", &ask.tool, 0, Some(&reason));
                }
                return reply(401, &reason);
            }
        }
        let used = self.used.entry(card.clone()).or_insert((0, 0));
        used.1 += 1;
        if used.1 > self.max_requests {
            return reply(429, "request limit reached");
        }
        if ask.tool != "read_file" {
            return reply(403, "only read_file is available");
        }
        let path = ask.args.get("path").and_then(Value::as_str).unwrap_or("");
        let real = match rules.check_path(path, &card) {
            Ok(real) => real,
            Err(reason) => {
                audit("refused", path, 0, Some(&reason));
                return reply(if reason == "not found" { 404 } else { 403 }, &reason);
            }
        };
        let size = match std::fs::metadata(&real) {
            Ok(meta) if meta.is_file() => meta.len(),
            Ok(_) => return reply(403, "not a file"),
            Err(_) => return reply(404, "not found"),
        };
        let room = self.bridge.max_file_bytes.min(self.max_bytes.saturating_sub(used.0));
        if room == 0 {
            audit("refused", path, 0, Some("byte limit reached"));
            return reply(413, "byte limit reached");
        }
        // Only `room` bytes: a huge file must not be loaded whole into memory.
        let mut bytes = Vec::new();
        if std::fs::File::open(&real).and_then(|f| f.take(room.min(size)).read_to_end(&mut bytes)).is_err() {
            return reply(404, "not readable");
        }
        used.0 += bytes.len() as u64;
        audit("read", path, bytes.len() as u64, None);
        let cut = if (bytes.len() as u64) < size { format!("\n[cut: first {} of {size} bytes]", bytes.len()) } else { String::new() };
        reply(200, &format!("{}{cut}", String::from_utf8_lossy(&bytes)))
    }

    /// One message of the relay; `None` when it is not an ask.
    pub fn on_message(&mut self, rules: &dyn BridgeRules, data: &str) -> Option<String> {
        let mut raw: Value = serde_json::from_str(data).ok()?;
        if !raw["args"].is_object() {
            raw.as_object_mut()?.insert("args".into(), Value::Object(Map::new()));
        }
        let ask: RelayAsk = serde_json::from_value(raw).ok()?;
        Some(js::stringify(&serde_json::to_value(self.answer(rules, &ask)).ok()?))
    }
}

/// The general switch of a running channel.
#[derive(Clone, Default)]
pub struct RelayStop(Arc<AtomicBool>);

impl RelayStop {
    pub fn stop(&self) {
        self.0.store(true, Ordering::SeqCst);
    }
    pub fn stopped(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// This end of the channel: an outbound WebSocket, reconnected with a backoff.
/// Blocks its thread until `stop`; then every later ask is refused.
pub fn connect_relay(url: &str, secret: &str, reader: &mut RelayReader, rules: &dyn BridgeRules, stop: &RelayStop, first_backoff: Duration, log: &dyn Fn(&str)) {
    let mut backoff = first_backoff;
    while !stop.stopped() {
        let socket = url.into_client_request().and_then(|mut request| {
            // The secret never travels in the address, where logs keep it.
            let value = format!("Bearer {secret}").parse().map_err(|_| tungstenite::Error::Url(tungstenite::error::UrlError::NoHostName))?;
            request.headers_mut().insert("authorization", value);
            tungstenite::connect(request)
        });
        if let Ok((mut ws, _)) = socket {
            backoff = first_backoff;
            log("mac-bridge relay: connected");
            if let tungstenite::stream::MaybeTlsStream::Plain(tcp) = ws.get_ref() {
                let _ = tcp.set_read_timeout(Some(Duration::from_millis(200)));
            }
            if let tungstenite::stream::MaybeTlsStream::Rustls(tls) = ws.get_ref() {
                let _ = tls.sock.set_read_timeout(Some(Duration::from_millis(200)));
            }
            while !stop.stopped() {
                let data = match ws.read() {
                    Ok(Message::Text(text)) => text.to_string(),
                    Ok(Message::Binary(bytes)) => String::from_utf8_lossy(&bytes).into_owned(),
                    Ok(_) => continue,
                    Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => continue,
                    Err(_) => break,
                };
                if let Some(answer) = reader.on_message(rules, &data) {
                    if ws.send(Message::text(answer)).is_err() {
                        break;
                    }
                }
            }
            if stop.stopped() {
                let _ = ws.close(None);
                let _ = ws.flush();
            }
        }
        let until = std::time::Instant::now() + backoff;
        while !stop.stopped() && std::time::Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20).min(backoff));
        }
        backoff = (backoff * 2).min(Duration::from_secs(60));
    }
    reader.kill();
}
