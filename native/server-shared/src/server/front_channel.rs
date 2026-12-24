//! `server/lib/front-channel.ts`: the receiving end of the private channel with
//! the server in front. `server-rs/src/channel.rs` already is the sending end
//! (it strips and stamps the headers) and is not redone here.
//!
//! A loopback caller counts as the owner, so what the front says about its
//! caller is believed only with the per-boot secret.

use serde_json::Value;

use crate::api::Env;
use crate::server::outbound_gate::{constant_time_eq, random_bytes};
use crate::shared::relay_http::{js_number, parse_json};

pub const SECRET_HEADER: &str = "x-topics-front";
pub const PEER_HEADER: &str = "x-topics-front-peer";
pub const VIA_HEADER: &str = "x-topics-front-via";
pub const SCHEME_HEADER: &str = "x-topics-front-scheme";
pub const GATE_HEADER: &str = "x-topics-front-gate";
const CHANNEL_HEADERS: [&str; 5] = [SECRET_HEADER, PEER_HEADER, VIA_HEADER, SCHEME_HEADER, GATE_HEADER];

/// The headers of one request, as `Headers` of `fetch`: names are
/// case-insensitive, a repeated header reads joined.
#[derive(Debug, Clone, Default)]
pub struct WireHeaders(Vec<(String, String)>);

impl WireHeaders {
    pub fn new<'a>(pairs: impl IntoIterator<Item = (&'a str, &'a str)>) -> Self {
        let value = |v: &str| v.trim_matches(['\t', '\n', '\r', ' ']).to_string();
        Self(pairs.into_iter().map(|(n, v)| (n.to_ascii_lowercase(), value(v))).collect())
    }

    pub fn get(&self, name: &str) -> Option<String> {
        let values: Vec<&str> = self.0.iter().filter(|(n, _)| n == name).map(|(_, v)| v.as_str()).collect();
        (!values.is_empty()).then(|| values.join(", "))
    }

    fn remove(&mut self, name: &str) {
        self.0.retain(|(n, _)| n != name);
    }
}

/// What the front said about one request, once believed.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Adopted {
    /// The address and whether the client spoke TLS.
    pub caller: Option<(String, bool)>,
    /// `markViaTunnel` of `server/lib/tunnel.ts`: the host marks the request.
    pub via_tunnel: bool,
    /// The verdict of the front's access gate; `None` leaves Bun's gate to decide.
    pub verdict: Option<Value>,
}

impl Adopted {
    /// `peerAddress`: `socket` is the address of the connection itself.
    pub fn peer_address<'a>(&'a self, socket: Option<&'a str>) -> Option<&'a str> {
        self.caller.as_ref().map(|(a, _)| a.as_str()).or(socket)
    }

    /// `publicUrl`: the scheme the CLIENT spoke. `None` for a URL that is not one.
    pub fn public_url(&self, url: &str) -> Option<url::Url> {
        let mut url = url::Url::parse(url).ok()?;
        if let Some((_, secure)) = self.caller {
            url::quirks::set_protocol(&mut url, if secure { "https" } else { "http" }).ok();
        }
        Some(url)
    }
}

#[derive(Debug, Default)]
pub struct FrontChannel {
    secret: Option<String>,
    started_behind: bool,
    public_port: f64,
}

impl FrontChannel {
    /// Reads the two variables and removes them: agents inherit our environment.
    pub fn from_env(env: &mut Env) -> Self {
        let mut take = |name: &str| env.remove(name).filter(|v| !v.is_empty());
        let secret = take("TOPICS_FRONT_SECRET");
        let public_port = take("TOPICS_FRONT_PUBLIC_PORT").map_or(f64::NAN, |v| js_number(&v));
        Self { started_behind: secret.is_some(), secret, public_port }
    }

    /// `frontPublicPort`: the port clients call, when a front started us.
    pub fn front_public_port(&self) -> Option<f64> {
        (self.started_behind && self.public_port.is_finite() && self.public_port.fract() == 0.0).then_some(self.public_port)
    }

    /// `openChannel`: `None` only when the system has no randomness.
    pub fn open_channel(&mut self) -> Option<String> {
        let secret: String = random_bytes::<32>()?.iter().map(|b| format!("{b:02x}")).collect();
        self.secret = Some(secret.clone());
        Some(secret)
    }

    /// `closeChannel`.
    pub fn close_channel(&mut self) {
        self.secret = None;
    }

    fn holds(&self, presented: &str) -> bool {
        match self.secret.as_deref() {
            Some(secret) if !secret.is_empty() => constant_time_eq(presented.as_bytes(), secret.as_bytes()),
            _ => false,
        }
    }

    /// `adoptFrontCaller`: the headers are removed whenever the secret header
    /// is there, believed or not.
    pub fn adopt_front_caller(&self, headers: &mut WireHeaders) -> Adopted {
        let mut adopted = Adopted::default();
        let Some(presented) = headers.get(SECRET_HEADER) else { return adopted };
        if let Some(address) = headers.get(PEER_HEADER).filter(|_| self.holds(&presented)) {
            let secure = headers.get(SCHEME_HEADER).as_deref() == Some("https");
            adopted.caller = Some((address, secure));
            adopted.via_tunnel = headers.get(VIA_HEADER).as_deref() == Some("tunnel");
            adopted.verdict = headers.get(GATE_HEADER).and_then(|v| parse_json(&v)).filter(|v| !v.is_null());
        }
        for name in CHANNEL_HEADERS {
            headers.remove(name);
        }
        adopted
    }

    /// A question of the front itself: the secret and no caller.
    fn asked_by_front(&self, headers: &WireHeaders, url: &str, path: &str) -> bool {
        headers.get(SECRET_HEADER).is_some_and(|presented| {
            headers.get(PEER_HEADER).is_none()
                && url::Url::parse(url).is_ok_and(|u| u.path() == path)
                && self.holds(&presented)
        })
    }

    /// `answerFrontGate`: whether to answer with the gate information.
    pub fn answers_front_gate(&self, headers: &WireHeaders, url: &str) -> bool {
        self.asked_by_front(headers, url, "/__front/gate")
    }

    /// `answerFrontPing`: the body to answer with.
    pub fn answer_front_ping(&self, headers: &WireHeaders, url: &str, pid: u32) -> Option<String> {
        self.asked_by_front(headers, url, "/__front/ping").then(|| format!("front-pid={pid};"))
    }

    /// `answerFrontPublish`: `None` for any other request, else the status and
    /// the frame to publish.
    pub fn answer_front_publish(&self, method: &str, headers: &WireHeaders, url: &str, body: &[u8]) -> Option<(u16, Option<Value>)> {
        if method != "POST" || !self.asked_by_front(headers, url, "/__front/publish") {
            return None;
        }
        Some(match parse_json(&crate::shared::relay_http::decode_utf8(body)) {
            Some(frame @ Value::Object(_)) => (204, Some(frame)),
            _ => (400, None),
        })
    }
}
