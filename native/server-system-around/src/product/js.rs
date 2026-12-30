//! The few behaviours of JavaScript this area has to reproduce and
//! `topics_server_core::js` does not have.

use serde_json::{Map, Value};

pub use topics_server_js::js_trim as trim;

pub use topics_server_js::is_space;

pub use topics_server_js::truthy;

pub use topics_server_js::string;

/// A JSON number from an f64: integers stay integers.
pub fn num(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9e15 {
        Value::from(n as i64)
    } else {
        Value::from(n)
    }
}

/// `Math.round`.
pub use topics_server_js::round;

pub use topics_server_js::string_to_number as number_of;

/// An object, not null and not an array.
pub fn record(v: &Value) -> Option<&Map<String, Value>> {
    v.as_object()
}

/// The `in` operator on a parsed object: own keys and those of `Object.prototype`.
pub fn has_key(map: &Map<String, Value>, key: &str) -> bool {
    map.contains_key(key)
        || matches!(
            key,
            "constructor" | "hasOwnProperty" | "isPrototypeOf" | "propertyIsEnumerable" | "toLocaleString" | "toString" | "valueOf"
                | "__proto__" | "__defineGetter__" | "__defineSetter__" | "__lookupGetter__" | "__lookupSetter__"
        )
}

pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::new();
    for &b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// `decodeURIComponent`; `None` where it throws `URIError`.
pub fn decode_uri_component(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let hex = |i: usize| -> Option<u8> {
        if *bytes.get(i)? != b'%' {
            return None;
        }
        let digit = |b: u8| (b as char).to_digit(16);
        Some((digit(*bytes.get(i + 1)?)? * 16 + digit(*bytes.get(i + 2)?)?) as u8)
    };
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'%' {
            out.push(bytes[i]);
            i += 1;
            continue;
        }
        let first = hex(i)?;
        i += 3;
        if first < 0x80 {
            out.push(first);
            continue;
        }
        let len = first.leading_ones() as usize;
        if !(2..=4).contains(&len) {
            return None;
        }
        let mut seq = vec![first];
        for _ in 1..len {
            seq.push(hex(i)?);
            i += 3;
        }
        out.extend_from_slice(std::str::from_utf8(&seq).ok()?.as_bytes());
    }
    String::from_utf8(out).ok()
}

/// `Date.parse` for the ISO shapes the database holds; without an offset the
/// time is local, a date alone is UTC.
pub fn date_parse(s: &str) -> Option<i64> {
    topics_server_js::parse_iso_day(s)?.instant_or(topics_server_js::local_instant)
}
