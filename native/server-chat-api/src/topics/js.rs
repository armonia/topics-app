//! The bits of JavaScript semantics the topics routes depend on.

use serde_json::{Map, Value};
use topics_server_core::js::{number, stringify};

/// `!!value`.
pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// `String(value)`.
pub fn to_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => number(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(|v| if v.is_null() { String::new() } else { to_string(v) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// `String.prototype.trim`.
pub fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

pub fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// The first `max` UTF-16 units. A surrogate pair cut in half is dropped.
pub fn utf16_slice(s: &str, max: usize) -> &str {
    let mut units = 0;
    for (at, c) in s.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &s[..at];
        }
    }
    s
}

/// The keys of an object in the order `Object.keys` gives them.
pub fn keys(map: &Map<String, Value>) -> Vec<String> {
    let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
    let mut numeric: Vec<(u32, &String)> = map.keys().filter_map(|k| Some((index(k)?, k))).collect();
    numeric.sort_by_key(|e| e.0);
    numeric.into_iter().map(|e| e.1.clone()).chain(map.keys().filter(|k| index(k).is_none()).cloned()).collect()
}

/// `decodeURIComponent`; `None` where JavaScript throws `URIError`.
pub fn decode_component(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = s.get(i + 1..i + 3).filter(|h| h.bytes().all(|b| b.is_ascii_hexdigit()))?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// `ctx.matchRoute`: the `:name` segments of `pattern`, decoded, in order.
/// `Some(Err(()))`: the path matches but a segment does not decode.
pub fn match_route(pathname: &str, pattern: &str) -> Option<Result<Vec<String>, ()>> {
    let want: Vec<&str> = pattern.split('/').collect();
    let got: Vec<&str> = pathname.split('/').collect();
    if want.len() != got.len() {
        return None;
    }
    let mut params = Vec::new();
    for (w, g) in want.iter().zip(&got) {
        if w.starts_with(':') {
            match decode_component(g) {
                Some(v) => params.push(v),
                None => return Some(Err(())),
            }
        } else if w != g {
            return None;
        }
    }
    Some(Ok(params))
}

/// Sets `topic[key]`, or removes it where JavaScript assigns `undefined`.
pub fn set(object: &mut Value, key: &str, value: Option<Value>) {
    if let Value::Object(map) = object {
        match value {
            Some(value) => {
                map.insert(key.to_string(), value);
            }
            None => {
                map.shift_remove(key);
            }
        }
    }
}

/// `a.b.c` on a value that may be anything.
pub fn text<'a>(object: &'a Value, key: &str) -> Option<&'a str> {
    object.get(key).and_then(Value::as_str)
}

/// `JSON.parse(text)`, then `JSON.stringify`.
pub fn restringify(value: &Value) -> String {
    stringify(value)
}
