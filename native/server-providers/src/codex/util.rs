//! JavaScript behaviours the codex files lean on.

use serde_json::{Map, Value};

pub use topics_server_js::is_space as is_js_space;

pub use topics_server_js::js_trim as trim;

/// `s.slice(0, units)`, counted in UTF-16 code units. A pair cut in half is the
/// replacement character, which is what Bun's lone surrogate is stored as.
pub fn head_utf16(s: &str, units: usize) -> String {
    let mut used = 0;
    let mut out = String::new();
    for c in s.chars() {
        if used + c.len_utf16() > units {
            if used < units {
                out.push('\u{fffd}');
            }
            break;
        }
        used += c.len_utf16();
        out.push(c);
    }
    out
}

/// `JSON.stringify(value)`.
pub fn stringify(value: &Value) -> String {
    topics_server_core::js::stringify(value)
}

pub use topics_server_js::string_or_undefined as js_string;

/// `Object.entries`: integer keys first, then the others as written.
pub fn entries(map: &Map<String, Value>) -> Vec<(&String, &Value)> {
    let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
    let mut numbered: Vec<_> = map.iter().filter(|(k, _)| index(k).is_some()).collect();
    numbered.sort_by_key(|(k, _)| index(k));
    numbered.into_iter().chain(map.iter().filter(|(k, _)| index(k).is_none())).collect()
}

/// `Date.parse` of an ISO 8601 time with a zone, as Codex writes them.
pub fn parse_iso_ms(s: &str) -> Option<i64> {
    topics_server_js::parse_iso_day(s).filter(|date| date.has_time && date.offset_min.is_some()).map(|date| date.utc_ms())
}

pub use topics_server_js::days_from_civil;
