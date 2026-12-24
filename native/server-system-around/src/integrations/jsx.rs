//! The JavaScript string habits the translated modules depend on.

use std::collections::HashMap;

/// `String.prototype.trim`: Unicode whitespace plus the BOM.
pub fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

pub fn len16(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `s.slice(0, n)` in UTF-16 units. A surrogate pair cut in half becomes U+FFFD,
/// which is what JavaScript's lone half turns into once written as UTF-8.
pub fn head16(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

/// `s.slice(-n)`.
pub fn tail16(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().collect();
    String::from_utf16_lossy(&units[units.len().saturating_sub(n)..])
}

pub type Env = HashMap<String, String>;

/// A non-empty variable: what `env.X || ...` reads in JavaScript.
pub fn var<'a>(env: &'a Env, name: &str) -> Option<&'a str> {
    env.get(name).map(String::as_str).filter(|v| !v.is_empty())
}

/// `String(value)` for a parsed JSON value.
pub fn string(value: &serde_json::Value) -> String {
    use serde_json::Value;
    match value {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(list) => list.iter().map(|v| if v.is_null() { String::new() } else { string(v) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// `decodeURIComponent`, `None` where it throws `URIError`.
pub fn decode_component(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3)?;
            if !hex.iter().all(u8::is_ascii_hexdigit) {
                return None;
            }
            out.push(u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf16_cuts_and_uri_errors() {
        assert_eq!(head16("a😀b", 2), "a\u{fffd}");
        assert_eq!(tail16("a😀b", 3), "😀b");
        assert_eq!(decode_component("a%2Fb"), Some("a/b".into()));
        for broken in ["%", "%e0%a4%a", "%+1", "%ff"] {
            assert_eq!(decode_component(broken), None);
        }
    }
}
