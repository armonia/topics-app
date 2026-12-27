//! `shared/relay-ws.ts`: a WebSocket inside the pipe.

use serde_json::{json, Map, Value};

use crate::http::{self, Headers};
use crate::js;
use crate::protocol::Data;

pub const KIND_WS: &str = "ws";
pub const KIND_WS_OPENED: &str = "wsok";
pub const KIND_WS_CLOSED: &str = "wsc";
pub const WS_OPEN: u16 = 101;
pub const CLOSE_NORMAL: u16 = 1000;
pub const CLOSE_ABNORMAL: u16 = 1006;

const MAX_PROTOCOLS: usize = 16;
const MAX_PROTOCOL: usize = 128;
const MAX_REASON: usize = 512;

#[derive(Debug, Clone, PartialEq)]
pub struct WsHead {
    pub path: String,
    pub headers: Option<Headers>,
    pub protocols: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WsOpenedHead {
    pub re: u64,
    pub status: u16,
    pub protocol: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WsClose {
    pub code: u16,
    pub reason: String,
}

fn protocol(v: &Value) -> Option<String> {
    v.as_str().filter(|p| p.len() <= MAX_PROTOCOL && http::is_token(p)).map(str::to_owned)
}

pub fn read_ws_head(raw: Option<&str>) -> Option<WsHead> {
    let m = http::head_object(raw)?;
    let path = m.get("p")?.as_str()?.to_owned();
    let headers = match m.get("h") {
        None => None,
        Some(v) => Some(http::read_headers(v)?),
    };
    let protocols = match m.get("sp") {
        None => None,
        Some(v) => {
            let list = v.as_array().filter(|l| l.len() <= MAX_PROTOCOLS)?;
            Some(list.iter().map(protocol).collect::<Option<Vec<_>>>()?)
        }
    };
    Some(WsHead { path, headers, protocols })
}

pub fn read_ws_opened_head(raw: Option<&str>) -> Option<WsOpenedHead> {
    let m = http::head_object(raw)?;
    let re = js::integer(m.get("re")).filter(|n| *n >= 0.0)? as u64;
    let status = js::integer(m.get("s")).filter(|n| (100.0..=599.0).contains(n))? as u16;
    let protocol = match m.get("sp") {
        None => None,
        Some(v) => Some(protocol(v)?),
    };
    Some(WsOpenedHead { re, status, protocol })
}

/// The stream of the socket that is closing.
pub fn read_ws_closed_head(raw: Option<&str>) -> Option<u64> {
    let m = http::head_object(raw)?;
    js::integer(m.get("w")).filter(|n| *n >= 0.0).map(|n| n as u64)
}

pub fn read_ws_close(raw: Option<&Data>) -> Option<WsClose> {
    let text = raw.map(|d| match d {
        Data::Text(s) => s.clone(),
        Data::Binary(b) => {
            let b = b.strip_prefix(b"\xef\xbb\xbf".as_slice()).unwrap_or(b);
            String::from_utf8_lossy(b).into_owned()
        }
    });
    let m = http::head_object(text.as_deref())?;
    let code = js::integer(m.get("c")).filter(|n| (1000.0..=4999.0).contains(n))? as u16;
    let reason = m.get("r")?.as_str().filter(|r| js::length(r) <= MAX_REASON)?.to_owned();
    Some(WsClose { code, reason })
}

impl WsHead {
    pub fn to_json(&self) -> String {
        let mut o = Map::new();
        o.insert("p".into(), self.path.as_str().into());
        if let Some(h) = &self.headers {
            o.insert("h".into(), http::pairs(h));
        }
        if let Some(sp) = &self.protocols {
            o.insert("sp".into(), sp.clone().into());
        }
        Value::Object(o).to_string()
    }
}

impl WsOpenedHead {
    pub fn to_json(&self) -> String {
        match &self.protocol {
            Some(sp) => json!({"re": self.re, "s": self.status, "sp": sp}),
            None => json!({"re": self.re, "s": self.status}),
        }
        .to_string()
    }
}

pub fn ws_closed_head(w: u64) -> String {
    json!({ "w": w }).to_string()
}

impl WsClose {
    pub fn to_json(&self) -> String {
        json!({"c": self.code, "r": self.reason}).to_string()
    }
}

/// `intestazioniUpgrade`: the request list, minus the handshake headers.
pub fn upgrade_headers(h: &[(String, String)]) -> Headers {
    let mut out = http::request_headers(h);
    out.retain(|(n, _)| !n.starts_with("sec-websocket-"));
    out
}

/// `codiceInviabile`: may this code be passed to a real `close()`?
pub fn sendable_code(c: u16) -> bool {
    c == CLOSE_NORMAL || (3000..=4999).contains(&c)
}
