//! JavaScript behaviours the ported code relies on.

use serde_json::{Map, Value};
use topics_server_core::js::{iso_time, number};

/// `!!v`.
pub(crate) fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `String(v)`.
pub(crate) fn string_of(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => number(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(|i| if i.is_null() { String::new() } else { string_of(i) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// `String.prototype.trim`.
pub(crate) fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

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

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}

/// `Date.parse`: the ISO 8601 forms the server writes, where a time with no zone
/// is read as UTC (Bun reads it in the server's zone); the free forms a person or
/// a mail header writes as the inbox reads them.
pub(crate) fn parse_date(s: &str) -> Option<i64> {
    parse_iso(s).or_else(|| crate::inbox::js::date_parse(s))
}

fn parse_iso(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    let digits = |from: usize, len: usize| -> Option<i64> {
        let part = b.get(from..from + len)?;
        part.iter().try_fold(0i64, |n, c| c.is_ascii_digit().then(|| n * 10 + i64::from(c - b'0')))
    };
    let year = digits(0, 4)?;
    let (mut month, mut day, mut at) = (1, 1, 4);
    if b.get(at) == Some(&b'-') {
        month = digits(at + 1, 2)?;
        at += 3;
        if b.get(at) == Some(&b'-') {
            day = digits(at + 1, 2)?;
            at += 3;
        }
    }
    let (mut hour, mut minute, mut second, mut milli, mut offset) = (0, 0, 0, 0, 0);
    if matches!(b.get(at), Some(b'T' | b' ' | b't')) {
        hour = digits(at + 1, 2)?;
        if b.get(at + 3) != Some(&b':') {
            return None;
        }
        minute = digits(at + 4, 2)?;
        at += 6;
        if b.get(at) == Some(&b':') {
            second = digits(at + 1, 2)?;
            at += 3;
            if b.get(at) == Some(&b'.') {
                at += 1;
                let mut scale = 100;
                let start = at;
                while b.get(at).is_some_and(u8::is_ascii_digit) {
                    milli += digits(at, 1)? * scale;
                    scale /= 10;
                    at += 1;
                }
                if at == start {
                    return None;
                }
            }
        }
        match b.get(at) {
            Some(b'Z' | b'z') => at += 1,
            Some(sign @ (b'+' | b'-')) => {
                let h = digits(at + 1, 2)?;
                let skip = if b.get(at + 3) == Some(&b':') { 4 } else { 3 };
                let m = digits(at + skip, 2)?;
                offset = (h * 60 + m) * if *sign == b'-' { -1 } else { 1 };
                at += skip + 2;
            }
            _ => {}
        }
    }
    let valid = at == b.len() && (1..=12).contains(&month) && (1..=31).contains(&day) && hour <= 24 && minute < 60 && second < 60;
    valid.then(|| (days_from_civil(year, month, day) * 86_400 + hour * 3600 + (minute - offset) * 60 + second) * 1000 + milli)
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
