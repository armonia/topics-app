//! The few places where the answer depends on how JavaScript reads or prints a value.

use serde_json::{Map, Number, Value};

const MAX_SAFE: f64 = 9_007_199_254_740_992.0;

/// `JSON.parse`: numbers are doubles, integer-like keys come first, a lone
/// surrogate is accepted (it becomes U+FFFD, as when Bun writes it out).
pub fn parse(text: &str) -> Option<Value> {
    let mut value = match serde_json::from_str(text) {
        Ok(value) => value,
        // Agents written in JavaScript cut strings in the middle of an emoji.
        Err(_) if text.contains("\\u") => serde_json::from_str(&replace_lone_surrogates(text)).ok()?,
        Err(_) => return None,
    };
    normalize(&mut value);
    Some(value)
}

fn escape_at(bytes: &[u8], at: usize) -> Option<u32> {
    if bytes.get(at..at + 2)? != b"\\u" {
        return None;
    }
    let hex = std::str::from_utf8(bytes.get(at + 2..at + 6)?).ok()?;
    u32::from_str_radix(hex, 16).ok()
}

fn replace_lone_surrogates(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while let Some(&byte) = bytes.get(at) {
        let take = if byte != b'\\' {
            1
        } else {
            match escape_at(bytes, at) {
                Some(0xD800..=0xDBFF) if matches!(escape_at(bytes, at + 6), Some(0xDC00..=0xDFFF)) => 12,
                Some(0xD800..=0xDFFF) => {
                    out.extend_from_slice(b"\\ufffd");
                    at += 6;
                    continue;
                }
                Some(_) => 6,
                None => 2,
            }
        };
        out.extend_from_slice(bytes.get(at..at + take).unwrap_or_default());
        at += take;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn array_index(key: &str) -> Option<u32> {
    let index: u32 = key.parse().ok()?;
    (index != u32::MAX && index.to_string() == key).then_some(index)
}

fn normalize(value: &mut Value) {
    match value {
        Value::Number(n) => {
            let Some(f) = n.as_f64() else { return };
            if f.fract() == 0.0 && f.abs() <= MAX_SAFE {
                *n = Number::from(f as i64);
            } else if let Some(double) = Number::from_f64(f) {
                *n = double;
            }
        }
        Value::Array(items) => items.iter_mut().for_each(normalize),
        Value::Object(map) => {
            map.values_mut().for_each(normalize);
            if map.keys().any(|k| array_index(k).is_some()) {
                let (mut indexed, named): (Vec<_>, Vec<_>) =
                    std::mem::take(map).into_iter().partition(|(k, _)| array_index(k).is_some());
                indexed.sort_by_key(|(k, _)| array_index(k));
                *map = indexed.into_iter().chain(named).collect::<Map<_, _>>();
            }
        }
        _ => {}
    }
}

/// `String(number)`.
pub use topics_server_js::number_text as number;

/// `JSON.stringify(value)`.
pub fn stringify(value: &Value) -> String {
    match value {
        Value::Number(n) => number(n.as_f64().unwrap_or(0.0)),
        Value::Array(items) => format!("[{}]", items.iter().map(stringify).collect::<Vec<_>>().join(",")),
        Value::Object(map) => {
            let fields: Vec<_> =
                map.iter().map(|(k, v)| format!("{}:{}", Value::from(k.as_str()), stringify(v))).collect();
            format!("{{{}}}", fields.join(","))
        }
        other => other.to_string(),
    }
}

pub use topics_server_js::string;

pub use topics_server_js::js_trim as trim;

/// `text.slice(0, units)`, counted in UTF-16 units. A pair is never cut.
pub fn head(text: &str, units: usize) -> &str {
    let mut used = 0;
    for (at, c) in text.char_indices() {
        used += c.len_utf16();
        if used > units {
            return text.get(..at).unwrap_or(text);
        }
    }
    text
}

/// The string under `key`, or `""` when it is anything else.
pub fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or_default()
}
