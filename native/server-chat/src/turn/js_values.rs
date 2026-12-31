//! Small pieces of JavaScript semantics the `turn` modules share.

use serde_json::Value;

pub use topics_server_js::truthy;

pub use topics_server_js::js_trim as trim;

/// `value.length` of a JavaScript string.
pub fn length(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `block.kind`, or `""`.
pub fn kind(block: &Value) -> &str {
    block.get("kind").and_then(Value::as_str).unwrap_or("")
}

/// `Date.parse` for the ISO 8601 forms the rows carry. A time with no zone is
/// read as UTC (JavaScript reads it in the local zone); `None` for anything else.
pub fn date_parse(text: &str) -> Option<i64> {
    topics_server_js::parse_iso_day(text).map(|date| date.utc_ms())
}
