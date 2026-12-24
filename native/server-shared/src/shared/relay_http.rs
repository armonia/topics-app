//! `shared/relay-http.ts`: an HTTP request inside the relay pipe, read strictly.
//!
//! The head comes from outside the home network. The JavaScript string rules it
//! is judged by (UTF-16 lengths, `JSON.parse`, `\s`) live here and are shared
//! with the other relay modules.

use serde_json::{json, Map, Value};

pub const GENERE_RICHIESTA: &str = "req";
pub const GENERE_RISPOSTA: &str = "res";

/// Headers as pairs: `set-cookie` repeats.
pub type Intestazioni = Vec<(String, String)>;

/// Head of a request, inside `h` of the `req` stream.
#[derive(Debug, Clone, PartialEq)]
pub struct TestaRichiesta {
    pub m: String,
    pub p: String,
    pub h: Option<Intestazioni>,
    pub ip: Option<String>,
}

/// Head of a response, inside `h` of the `res` stream.
#[derive(Debug, Clone, PartialEq)]
pub struct TestaRisposta {
    pub re: f64,
    pub s: u16,
    pub h: Option<Intestazioni>,
}

const METHODS: [&str; 7] = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const MAX_HEADERS: usize = 100;
const MAX_NAME: usize = 256;
const MAX_VALUE: usize = 8 * 1024;
const MAX_HEAD: usize = 16 * 1024;
/// Nesting a head may have. Bun has no such cap; a head this deep is refused.
const MAX_DEPTH: usize = 200;

const FORBIDDEN_REQUEST: [&str; 16] = [
    "connection", "keep-alive", "transfer-encoding", "upgrade", "te", "trailer",
    "proxy-authenticate", "proxy-authorization", "host", "content-length", "expect",
    "cf-connecting-ip", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip",
];
const FORBIDDEN_REPLY: [&str; 10] = [
    "connection", "keep-alive", "transfer-encoding", "upgrade", "te", "trailer",
    "proxy-authenticate", "proxy-authorization", "content-encoding", "content-length",
];

/// JavaScript `\s` and what `trim` removes.
pub fn is_js_space(c: char) -> bool {
    matches!(c, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// `text.trim()`.
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// `text.length`.
pub fn utf16_len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// `new TextDecoder().decode(bytes)`: lossy, a leading BOM dropped.
pub fn decode_utf8(bytes: &[u8]) -> String {
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    String::from_utf8_lossy(bytes).into_owned()
}

/// `Number(text)`.
pub fn js_number(text: &str) -> f64 {
    let text = js_trim(text);
    if text.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if text.get(..2).is_some_and(|p| p.eq_ignore_ascii_case(prefix)) {
            let digits = &text[2..];
            if digits.is_empty() {
                return f64::NAN;
            }
            return digits
                .chars()
                .try_fold(0.0, |n, c| c.to_digit(radix).map(|d| n * f64::from(radix) + f64::from(d)))
                .unwrap_or(f64::NAN);
        }
    }
    let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
    if unsigned == "Infinity" {
        return if text.starts_with('-') { f64::NEG_INFINITY } else { f64::INFINITY };
    }
    // Rust also reads "inf" and "nan"; JavaScript does not.
    if !unsigned.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-')) {
        return f64::NAN;
    }
    text.parse().unwrap_or(f64::NAN)
}

/// `JSON.parse`, `None` where it throws. Unlike `serde_json` it takes a number
/// too large for a double (read here as `null`, which no check accepts as a
/// number) and a lone surrogate (read as U+FFFD, the same UTF-16 length).
pub fn parse_json(text: &str) -> Option<Value> {
    let mut parser = Parser { text, at: 0 };
    let value = parser.value(0)?;
    parser.space();
    (parser.at == text.len()).then_some(value)
}

struct Parser<'a> {
    text: &'a str,
    at: usize,
}

impl Parser<'_> {
    fn peek(&self) -> Option<u8> {
        self.text.as_bytes().get(self.at).copied()
    }

    fn space(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }

    fn eat(&mut self, byte: u8) -> Option<()> {
        self.space();
        (self.peek()? == byte).then(|| self.at += 1)
    }

    fn value(&mut self, depth: usize) -> Option<Value> {
        if depth > MAX_DEPTH {
            return None;
        }
        self.space();
        match self.peek()? {
            b'"' => Some(Value::String(self.string()?)),
            b'[' => {
                self.at += 1;
                let mut items = Vec::new();
                if self.eat(b']').is_some() {
                    return Some(Value::Array(items));
                }
                loop {
                    items.push(self.value(depth + 1)?);
                    if self.eat(b',').is_none() {
                        self.eat(b']')?;
                        return Some(Value::Array(items));
                    }
                }
            }
            b'{' => {
                self.at += 1;
                let mut map = Map::new();
                if self.eat(b'}').is_some() {
                    return Some(Value::Object(map));
                }
                loop {
                    self.space();
                    let key = self.string()?;
                    self.eat(b':')?;
                    let value = self.value(depth + 1)?;
                    map.insert(key, value);
                    if self.eat(b',').is_none() {
                        self.eat(b'}')?;
                        return Some(Value::Object(map));
                    }
                }
            }
            _ => {
                for (word, value) in [("true", json!(true)), ("false", json!(false)), ("null", Value::Null)] {
                    if self.text[self.at..].starts_with(word) {
                        self.at += word.len();
                        return Some(value);
                    }
                }
                self.number()
            }
        }
    }

    fn digits(&mut self) -> usize {
        let start = self.at;
        while self.peek().is_some_and(|b| b.is_ascii_digit()) {
            self.at += 1;
        }
        self.at - start
    }

    fn number(&mut self) -> Option<Value> {
        let start = self.at;
        if self.peek() == Some(b'-') {
            self.at += 1;
        }
        let zero = self.peek() == Some(b'0');
        let whole = self.digits();
        if whole == 0 || (zero && whole > 1) {
            return None;
        }
        if self.peek() == Some(b'.') {
            self.at += 1;
            if self.digits() == 0 {
                return None;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.at += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.at += 1;
            }
            if self.digits() == 0 {
                return None;
            }
        }
        let n: f64 = self.text[start..self.at].parse().ok()?;
        Some(serde_json::Number::from_f64(n).map_or(Value::Null, Value::Number))
    }

    fn hex4(&mut self) -> Option<u16> {
        let digits = self.text.get(self.at..self.at + 4)?;
        if !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        self.at += 4;
        u16::from_str_radix(digits, 16).ok()
    }

    fn string(&mut self) -> Option<String> {
        if self.peek()? != b'"' {
            return None;
        }
        self.at += 1;
        let mut units: Vec<u16> = Vec::new();
        loop {
            let c = self.text[self.at..].chars().next()?;
            self.at += c.len_utf8();
            match c {
                '"' => return Some(String::from_utf16_lossy(&units)),
                '\\' => {
                    let escape = self.peek()?;
                    self.at += 1;
                    units.push(match escape {
                        b'"' => 34,
                        b'\\' => 92,
                        b'/' => 47,
                        b'b' => 8,
                        b'f' => 12,
                        b'n' => 10,
                        b'r' => 13,
                        b't' => 9,
                        b'u' => self.hex4()?,
                        _ => return None,
                    });
                }
                c if (c as u32) < 32 => return None,
                c => units.extend_from_slice(c.encode_utf16(&mut [0; 2])),
            }
        }
    }
}

/// An integer in the sense of `Number.isInteger`.
pub fn integer(value: Option<&Value>) -> Option<f64> {
    value?.as_f64().filter(|n| n.is_finite() && n.fract() == 0.0)
}

/// Control characters other than tab.
pub fn has_controls(text: &str) -> bool {
    text.chars().any(|c| c != '\t' && ((c as u32) < 32 || c as u32 == 127))
}

/// An HTTP token.
pub fn is_token(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

fn clean(headers: &[(String, String)], forbidden: impl Fn(&str) -> bool) -> Intestazioni {
    let mut out = Vec::new();
    for (name, value) in headers {
        if out.len() >= MAX_HEADERS {
            break;
        }
        let name = name.to_lowercase();
        if !is_token(&name) || name.len() > MAX_NAME || forbidden(&name) {
            continue;
        }
        if utf16_len(value) > MAX_VALUE || has_controls(value) {
            continue;
        }
        out.push((name, value.clone()));
    }
    out
}

/// `intestazioniRichiesta`: what of a guest's request reaches the machine.
pub fn intestazioni_richiesta(headers: &[(String, String)]) -> Intestazioni {
    clean(headers, |n| FORBIDDEN_REQUEST.contains(&n))
}

/// `intestazioniRisposta`: what of the reply goes back.
pub fn intestazioni_risposta(headers: &[(String, String)]) -> Intestazioni {
    clean(headers, |n| FORBIDDEN_REPLY.contains(&n))
}

/// The `h` of a head: `Some(None)` when absent, `None` when malformed.
pub fn read_headers(head: &Map<String, Value>) -> Option<Option<Intestazioni>> {
    let Some(raw) = head.get("h") else { return Some(None) };
    let items = raw.as_array().filter(|a| a.len() <= MAX_HEADERS)?;
    let pairs: Option<Intestazioni> = items
        .iter()
        .map(|pair| match pair.as_array()?.as_slice() {
            [Value::String(n), Value::String(v)] => Some((n.clone(), v.clone())),
            _ => None,
        })
        .collect();
    pairs.map(Some)
}

/// A head as a JSON object, within the size cap.
pub fn read_object(raw: &str) -> Option<Map<String, Value>> {
    if raw.is_empty() || utf16_len(raw) > MAX_HEAD {
        return None;
    }
    match parse_json(raw)? {
        Value::Object(map) => Some(map),
        _ => None,
    }
}

fn digits_1_3(part: &str) -> bool {
    (1..=3).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_digit())
}

/// `ipAccettabile`: a string that may be written on an approval sign.
pub fn ip_accettabile(value: &str) -> bool {
    if value.is_empty() || utf16_len(value) > 45 {
        return false;
    }
    let parts: Vec<&str> = value.split('.').collect();
    if parts.len() == 4 && parts.iter().all(|p| digits_1_3(p)) {
        return parts.iter().all(|p| p.parse::<u16>().is_ok_and(|n| n <= 255));
    }
    let head = parts.first().copied().unwrap_or_default();
    parts.len() <= 4
        && !head.is_empty()
        && head.bytes().all(|b| b.is_ascii_hexdigit() || b == b':')
        && parts.iter().skip(1).all(|p| digits_1_3(p))
        && value.contains(':')
}

/// `risolviUrlLocale`: where a request is replayed, or `None`.
pub fn risolvi_url_locale(port: f64, path: &str, tls: bool) -> Option<url::Url> {
    if !(port.fract() == 0.0 && (1.0..=65535.0).contains(&port)) {
        return None;
    }
    if path.is_empty() || utf16_len(path) > 8 * 1024 || !path.starts_with('/') || path.starts_with("//") {
        return None;
    }
    if path.chars().any(|c| is_js_space(c) || c == '\\') || has_controls(path) {
        return None;
    }
    let base = format!("{}://127.0.0.1:{port}", if tls { "https" } else { "http" });
    let resolved = url::Url::parse(&base).ok()?.join(path).ok()?;
    // The origin is written without a default port, so `:80` never matches `base` (as in Bun).
    (resolved.origin().ascii_serialization() == base).then_some(resolved)
}

/// `leggiTestaRichiesta`.
pub fn leggi_testa_richiesta(raw: &str) -> Option<TestaRichiesta> {
    let head = read_object(raw)?;
    let m = head.get("m")?.as_str().filter(|m| METHODS.contains(m))?.to_string();
    let p = head.get("p")?.as_str()?.to_string();
    let h = read_headers(&head)?;
    let ip = head.get("ip").and_then(Value::as_str).filter(|ip| ip_accettabile(ip)).map(str::to_string);
    Some(TestaRichiesta { m, p, h, ip })
}

/// `leggiTestaRisposta`.
pub fn leggi_testa_risposta(raw: &str) -> Option<TestaRisposta> {
    let head = read_object(raw)?;
    let re = integer(head.get("re")).filter(|n| *n >= 0.0)?;
    let s = integer(head.get("s")).filter(|n| (100.0..=599.0).contains(n))? as u16;
    let h = read_headers(&head)?;
    Some(TestaRisposta { re, s, h })
}

impl TestaRichiesta {
    /// The object Bun returns, keys in its order.
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.insert("m".into(), json!(self.m));
        out.insert("p".into(), json!(self.p));
        if let Some(h) = &self.h {
            out.insert("h".into(), json!(h));
        }
        if let Some(ip) = &self.ip {
            out.insert("ip".into(), json!(ip));
        }
        Value::Object(out)
    }
}

impl TestaRisposta {
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.insert("re".into(), json!(self.re));
        out.insert("s".into(), json!(self.s));
        if let Some(h) = &self.h {
            out.insert("h".into(), json!(h));
        }
        Value::Object(out)
    }
}

/// `scriviTesta`: `JSON.stringify` of the head.
pub fn scrivi_testa(head: &Value) -> String {
    topics_server_core::js::stringify(head)
}
