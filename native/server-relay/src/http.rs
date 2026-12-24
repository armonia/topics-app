//! `shared/relay-http.ts`: the head of a request inside the pipe, and what of it
//! is accepted.

use serde_json::{json, Map, Value};
use url::Url;

use crate::js;

pub const KIND_REQUEST: &str = "req";
pub const KIND_RESPONSE: &str = "res";

/// Headers as pairs: `set-cookie` repeats.
pub type Headers = Vec<(String, String)>;

#[derive(Debug, Clone, PartialEq)]
pub struct RequestHead {
    pub method: String,
    pub path: String,
    pub headers: Option<Headers>,
    /// The real address of the caller, written by the relay.
    pub ip: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ResponseHead {
    pub re: u64,
    pub status: u16,
    pub headers: Option<Headers>,
}

const METHODS: [&str; 7] = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
pub(crate) const MAX_HEADERS: usize = 100;
const MAX_NAME: usize = 256;
const MAX_VALUE: usize = 8 * 1024;
pub(crate) const MAX_HEAD: usize = 16 * 1024;

/// An HTTP token: what a header or subprotocol name may be made of.
pub(crate) fn is_token(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

fn has_controls(v: &str) -> bool {
    v.chars().any(|c| c != '\t' && (c < ' ' || c == '\u{7f}'))
}

const HOP: [&str; 8] = [
    "connection",
    "keep-alive",
    "transfer-encoding",
    "upgrade",
    "te",
    "trailer",
    "proxy-authenticate",
    "proxy-authorization",
];
const FORBIDDEN_REQUEST: [&str; 8] = [
    "host",
    "content-length",
    "expect",
    "cf-connecting-ip",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-real-ip",
];
const FORBIDDEN_RESPONSE: [&str; 2] = ["content-encoding", "content-length"];

fn clean(h: &[(String, String)], forbidden: &[&str]) -> Headers {
    let mut out = Vec::new();
    for (n, v) in h {
        if out.len() >= MAX_HEADERS {
            break;
        }
        let name = n.to_lowercase();
        if !is_token(&name) || name.len() > MAX_NAME {
            continue;
        }
        if HOP.contains(&name.as_str()) || forbidden.contains(&name.as_str()) {
            continue;
        }
        if js::length(v) > MAX_VALUE || has_controls(v) {
            continue;
        }
        out.push((name, v.clone()));
    }
    out
}

/// What of a guest request reaches the machine.
pub fn request_headers(h: &[(String, String)]) -> Headers {
    clean(h, &FORBIDDEN_REQUEST)
}

/// And what of the response goes back.
pub fn response_headers(h: &[(String, String)]) -> Headers {
    clean(h, &FORBIDDEN_RESPONSE)
}

/// A list of pairs of strings, at most [`MAX_HEADERS`] long.
pub(crate) fn read_headers(v: &Value) -> Option<Headers> {
    let list = v.as_array()?;
    if list.len() > MAX_HEADERS {
        return None;
    }
    list.iter()
        .map(|pair| match pair.as_array()?.as_slice() {
            [n, v] => Some((n.as_str()?.to_owned(), v.as_str()?.to_owned())),
            _ => None,
        })
        .collect()
}

/// A head string as an object, within the size limit.
pub(crate) fn head_object(raw: Option<&str>) -> Option<Map<String, Value>> {
    let raw = raw?;
    if raw.is_empty() || js::length(raw) > MAX_HEAD {
        return None;
    }
    match js::parse(raw)? {
        Value::Object(o) => Some(o),
        _ => None,
    }
}

/// `ipAccettabile`: an address that may be taken from another process.
pub fn acceptable_ip(v: &str) -> bool {
    if v.is_empty() || js::length(v) > 45 {
        return false;
    }
    let digits = |s: &str| !s.is_empty() && s.len() <= 3 && s.bytes().all(|b| b.is_ascii_digit());
    let parts: Vec<&str> = v.split('.').collect();
    if parts.len() == 4 && parts.iter().all(|p| digits(p)) {
        return parts.iter().all(|p| p.parse::<u32>().is_ok_and(|n| n <= 255));
    }
    // IPv6, the mapped form included.
    let head_ok = !parts[0].is_empty() && parts[0].bytes().all(|b| b.is_ascii_hexdigit() || b == b':');
    head_ok && parts.len() <= 4 && parts[1..].iter().all(|p| digits(p)) && v.contains(':')
}

/// `risolviUrlLocale`: where a request is replayed, or `None`. The path must
/// stay a path: the machine must never become a bridge to its own network.
pub fn resolve_local_url(port: u32, path: &str, tls: bool) -> Option<Url> {
    if !(1..=65535).contains(&port) {
        return None;
    }
    if path.is_empty() || js::length(path) > 8 * 1024 {
        return None;
    }
    if !path.starts_with('/') || path.starts_with("//") {
        return None;
    }
    if path.chars().any(|c| js::is_space(c) || c == '\\') || has_controls(path) {
        return None;
    }
    let base = format!("{}://127.0.0.1:{port}", if tls { "https" } else { "http" });
    let u = Url::parse(&base).ok()?.join(path).ok()?;
    // Bun parity (defect): the origin is compared with the string just built, so
    // the default port (443 with TLS, 80 without) refuses every path.
    (u.origin().ascii_serialization() == base).then_some(u)
}

pub fn read_request_head(raw: Option<&str>) -> Option<RequestHead> {
    let m = head_object(raw)?;
    let method = m.get("m")?.as_str().filter(|x| METHODS.contains(x))?.to_owned();
    let path = m.get("p")?.as_str()?.to_owned();
    let headers = match m.get("h") {
        None => None,
        Some(v) => Some(read_headers(v)?),
    };
    // A bad address is dropped, it does not kill a good request.
    let ip = m.get("ip").and_then(Value::as_str).filter(|ip| acceptable_ip(ip)).map(str::to_owned);
    Some(RequestHead { method, path, headers, ip })
}

pub fn read_response_head(raw: Option<&str>) -> Option<ResponseHead> {
    let m = head_object(raw)?;
    let re = js::integer(m.get("re")).filter(|n| *n >= 0.0)? as u64;
    let status = js::integer(m.get("s")).filter(|n| (100.0..=599.0).contains(n))? as u16;
    let headers = match m.get("h") {
        None => None,
        Some(v) => Some(read_headers(v)?),
    };
    Some(ResponseHead { re, status, headers })
}

pub(crate) fn pairs(h: &[(String, String)]) -> Value {
    Value::Array(h.iter().map(|(n, v)| json!([n, v])).collect())
}

impl RequestHead {
    /// `scriviTesta`.
    pub fn to_json(&self) -> String {
        let mut o = Map::new();
        o.insert("m".into(), self.method.as_str().into());
        o.insert("p".into(), self.path.as_str().into());
        if let Some(h) = &self.headers {
            o.insert("h".into(), pairs(h));
        }
        if let Some(ip) = &self.ip {
            o.insert("ip".into(), ip.as_str().into());
        }
        Value::Object(o).to_string()
    }
}

impl ResponseHead {
    /// `scriviTesta`.
    pub fn to_json(&self) -> String {
        let mut o = Map::new();
        o.insert("re".into(), self.re.into());
        o.insert("s".into(), self.status.into());
        if let Some(h) = &self.headers {
            o.insert("h".into(), pairs(h));
        }
        Value::Object(o).to_string()
    }
}
