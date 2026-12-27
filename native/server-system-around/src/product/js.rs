//! The few behaviours of JavaScript this area has to reproduce and
//! `topics_server_core::js` does not have.

use serde_json::{Map, Value};

/// `String.prototype.trim`: not the same set as `str::trim` (U+FEFF yes, U+0085 no).
pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `\s` of a regular expression, and what `trim` drops.
pub fn is_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

/// JS truthiness of a JSON value.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// `String(value)` for a JSON value.
pub fn string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { string(x) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// A JSON number from an f64: integers stay integers.
pub fn num(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9e15 {
        Value::from(n as i64)
    } else {
        Value::from(n)
    }
}

/// `Math.round`.
pub fn round(n: f64) -> f64 {
    (n + 0.5).floor()
}

/// `Number(string)`.
pub fn number_of(s: &str) -> f64 {
    let t = trim(s);
    if t.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some(rest) = t.strip_prefix(prefix).or_else(|| t.strip_prefix(&prefix.to_uppercase())) {
            return u64::from_str_radix(rest, radix).map_or(f64::NAN, |n| n as f64);
        }
    }
    match t {
        "Infinity" | "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        _ if t.chars().all(|c| c.is_ascii_digit() || "+-.eE".contains(c)) => t.parse().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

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
    use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, TimeZone};
    if let Ok(t) = DateTime::parse_from_rfc3339(s) {
        return Some(t.timestamp_millis());
    }
    for format in ["%Y-%m-%dT%H:%M:%S%.f%#z", "%Y-%m-%dT%H:%M%#z", "%Y-%m-%d %H:%M:%S%.f%#z"] {
        if let Ok(t) = DateTime::parse_from_str(s, format) {
            return Some(t.timestamp_millis());
        }
    }
    for format in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M"] {
        if let Ok(t) = NaiveDateTime::parse_from_str(s, format) {
            return Local.from_local_datetime(&t).earliest().map(|t| t.timestamp_millis());
        }
    }
    let date = NaiveDate::parse_from_str(s, "%Y-%m-%d").ok()?;
    Some(date.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis())
}
