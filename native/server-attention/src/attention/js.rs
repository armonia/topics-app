//! JavaScript behaviours the ported code relies on.

use serde_json::{Map, Value};
use topics_server_core::js::iso_time;

pub(crate) use topics_server_js::truthy_opt as truthy;

pub(crate) use topics_server_js::string as string_of;

pub(crate) use topics_server_js::js_trim as trim;

/// `s.slice(0, units)`, in UTF-16 units; a pair cut in half is dropped.
pub(crate) fn head(s: &str, units: usize) -> &str {
    let mut used = 0;
    for (at, c) in s.char_indices() {
        used += c.len_utf16();
        if used > units {
            return &s[..at];
        }
    }
    s
}

pub(crate) fn text<'a>(map: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    map.get(key).and_then(Value::as_str)
}

/// `value ?? null` for an optional string.
pub(crate) fn or_null(v: Option<&str>) -> Value {
    v.map(Value::from).unwrap_or(Value::Null)
}

/// `new Date(ms).toISOString()`.
pub(crate) fn iso(ms: i64) -> String {
    iso_time(ms)
}


/// `Date.parse`: the ISO 8601 forms the server writes, where a time with no zone
/// is read as UTC (Bun reads it in the server's zone); the free forms a person or
/// a mail header writes as the inbox reads them.
pub(crate) fn parse_date(s: &str) -> Option<i64> {
    topics_server_js::parse_iso(s).map(|date| date.utc_ms()).or_else(|| crate::inbox::js::date_parse(s))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_read_back_as_they_are_written() {
        for ms in [0, 1_767_323_045_007, -1] {
            assert_eq!(parse_date(&iso(ms)), Some(ms));
        }
        assert_eq!(parse_date("2026-01-02T03:04:05+01:00"), parse_date("2026-01-02T02:04:05Z"));
        assert_eq!(parse_date("tomorrow"), None);
        // Not ISO, and a date for `Date.parse`.
        assert_eq!(parse_date("Fri, 2 Jan 2026 03:04:05 +0100"), parse_date("2026-01-02T02:04:05Z"));
        assert_eq!(parse_date("January 2, 2026 03:04:05 GMT"), parse_date("2026-01-02T03:04:05Z"));
    }

    #[test]
    fn strings_are_cut_in_utf16_units() {
        assert_eq!(head("a😀b", 2), "a");
        assert_eq!(head("a😀b", 3), "a😀");
    }
}
