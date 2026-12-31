//! JavaScript semantics the Bun code relies on for values from outside.

use serde_json::Value;

pub use topics_server_js::truthy;

/// `a === b` for two values parsed apart: objects are never the same reference.
pub fn strict_eq(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) | (Some(Value::Null), Some(Value::Null)) => true,
        (Some(Value::Bool(a)), Some(Value::Bool(b))) => a == b,
        (Some(Value::Number(a)), Some(Value::Number(b))) => a.as_f64() == b.as_f64(),
        (Some(Value::String(a)), Some(Value::String(b))) => a == b,
        _ => false,
    }
}

pub use topics_server_js::string_or_undefined as string;

pub use topics_server_js::is_space;

pub use topics_server_js::js_trim as trim;

/// `s.length`.
pub fn len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `s.slice(0, n)`; a surrogate pair cut in half becomes U+FFFD.
pub fn head(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

/// `JSON.parse`, also for the lone surrogate escapes JavaScript accepts.
pub fn parse(text: &str) -> Option<Value> {
    match serde_json::from_str(text) {
        Ok(v) => Some(v),
        Err(_) if text.contains("\\u") => serde_json::from_str(&without_lone_surrogates(text)).ok(),
        Err(_) => None,
    }
}

fn without_lone_surrogates(text: &str) -> String {
    let bytes = text.as_bytes();
    let unit = |at: usize| -> Option<u32> {
        if bytes.get(at) != Some(&b'\\') || bytes.get(at + 1) != Some(&b'u') {
            return None;
        }
        let hex = std::str::from_utf8(bytes.get(at + 2..at + 6)?).ok()?;
        u32::from_str_radix(hex, 16).ok()
    };
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if let Some(u) = unit(i) {
            let high = (0xd800..0xdc00).contains(&u);
            let paired = high && unit(i + 6).is_some_and(|l| (0xdc00..0xe000).contains(&l));
            if paired {
                out.extend_from_slice(&bytes[i..i + 12]);
                i += 12;
            } else if high || (0xdc00..0xe000).contains(&u) {
                out.extend_from_slice(b"\\ufffd");
                i += 6;
            } else {
                out.extend_from_slice(&bytes[i..i + 6]);
                i += 6;
            }
        } else if bytes[i] == b'\\' && i + 1 < bytes.len() {
            out.extend_from_slice(&bytes[i..i + 2]);
            i += 2;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `Date.parse` for the ISO 8601 forms (the ones transcripts and rows hold);
/// `None` is `NaN`. A date and time without offset is local time.
pub fn date_parse(s: &str) -> Option<i64> {
    topics_server_js::parse_iso(s)?.instant_or(topics_server_js::local_instant)
}
