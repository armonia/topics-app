//! The few JavaScript behaviours the ported code depends on.

use serde_json::Value;
pub use topics_server_core::js::{iso_time, now_ms, stringify};

pub use topics_server_js::truthy_opt as truthy;

/// `${value}` in a template string.
pub fn to_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(|v| if v.is_null() { String::new() } else { to_string(v) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

pub use topics_server_js::js_trim as trim;

/// `text.length`.
pub fn len16(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `text.slice(start, end)` on UTF-16 units; a split surrogate becomes U+FFFD.
pub fn slice16(text: &str, start: usize, end: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    let end = end.min(units.len());
    String::from_utf16_lossy(&units[start.min(end)..end])
}

/// `encodeURIComponent`.
pub fn encode_uri_component(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub use topics_server_js::to_fixed;

/// `Date.parse` for the ISO shapes the server writes; `None` is `NaN`.
/// A time with no zone is read as UTC.
pub fn parse_time(text: &str) -> Option<i64> {
    topics_server_js::parse_iso_day(text).map(|date| date.utc_ms())
}

/// `crypto.randomUUID()`.
pub fn uuid_v4() -> String {
    let mut b = [0u8; 16];
    if getrandom::fill(&mut b).is_err() {
        b[..8].copy_from_slice(&now_ms().to_le_bytes());
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}
