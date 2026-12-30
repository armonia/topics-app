//! The few JavaScript string and value behaviours the port depends on.

use serde_json::{Map, Value};


pub use topics_server_js::js_trim as trim;

/// `s.length`: UTF-16 code units.
pub fn len16(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// `s.slice(0, units)`. JS keeps half of a surrogate pair cut in two; a Rust
/// string cannot, so the whole character is dropped.
pub fn head16(s: &str, units: usize) -> &str {
    let mut used = 0;
    for (at, c) in s.char_indices() {
        used += c.len_utf16();
        if used > units {
            return s.get(..at).unwrap_or(s);
        }
    }
    s
}

pub fn str_of<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn index_of(key: &str) -> Option<u32> {
    let n: u32 = key.parse().ok()?;
    (n != u32::MAX && n.to_string() == key).then_some(n)
}

/// The entries of an object in JavaScript's order: integer-like keys first.
pub fn entries(map: &Map<String, Value>) -> Vec<(&String, &Value)> {
    let mut indexed: Vec<_> = map.iter().filter_map(|(k, v)| Some((index_of(k)?, k, v))).collect();
    indexed.sort_by_key(|e| e.0);
    let others = map.iter().filter(|(k, _)| index_of(k).is_none());
    indexed.into_iter().map(|(_, k, v)| (k, v)).chain(others).collect()
}

/// `Date.parse` for the ISO 8601 forms the CLI writes. A time with no zone is
/// read as UTC (JavaScript reads it as local); other formats are not read.
pub fn parse_iso(s: &str) -> Option<i64> {
    topics_server_js::parse_iso_day(s).map(|date| date.utc_ms())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_javascript_reads() {
        assert_eq!(parse_iso("2026-01-02T03:04:05.007Z"), Some(1_767_323_045_007));
        assert_eq!(parse_iso("2026-01-02T04:04:05.007+01:00"), Some(1_767_323_045_007));
        assert_eq!(parse_iso("soon"), None);
        assert_eq!(head16("a😀b", 2), "a");
        assert_eq!(len16("a😀"), 3);
        assert_eq!(trim("\u{feff} x\u{85} "), "x\u{85}");
    }
}
