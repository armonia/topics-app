//! JavaScript behaviours the modules of this group have to reproduce.

use serde_json::Value;

/// What `\s` and `String.prototype.trim` call white space.
pub use topics_server_js::SPACE_CLASS as JS_WS;

pub use topics_server_js::is_space as is_js_space;

pub use topics_server_js::js_trim;

pub use topics_server_js::utf16_len;

pub use topics_server_js::utf16_head as utf16_prefix;

pub use topics_server_js::truthy_opt as truthy;

pub use topics_server_js::string_to_number as js_number;

/// `Date.parse` of the ISO forms the database holds. A time with no zone is read
/// as UTC (JavaScript reads it as local time).
pub fn parse_iso_ms(text: &str) -> Option<i64> {
    topics_server_js::parse_iso_day(text).map(|date| date.utc_ms())
}

/// `Object.entries`: integer-like keys first, in numeric order.
pub fn js_entries(map: &serde_json::Map<String, Value>) -> Vec<(&String, &Value)> {
    let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
    let mut first: Vec<_> = map.iter().filter(|(k, _)| index(k).is_some()).collect();
    first.sort_by_key(|(k, _)| index(k));
    first.extend(map.iter().filter(|(k, _)| index(k).is_none()));
    first
}

/// `mtimeMs` of a file.
pub fn mtime_ms(meta: &std::fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as f64 * 1e3 + f64::from(d.subsec_nanos()) / 1e6)
        .unwrap_or(0.0)
}
