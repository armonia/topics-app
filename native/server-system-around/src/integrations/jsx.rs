//! The JavaScript string habits the translated modules depend on.

use std::collections::HashMap;

pub use topics_server_js::js_trim as trim;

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

pub use topics_server_js::string;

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
