//! What JavaScript does with strings, numbers and dates, where Rust differs.

use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, TimeZone};
use serde_json::Value;

/// `String.prototype.trim`.
pub fn trim(text: &str) -> &str {
    text.trim_matches(is_space)
}

pub fn trim_end(text: &str) -> &str {
    text.trim_end_matches(is_space)
}

fn is_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

/// `text.slice(0, n)`: `n` counts UTF-16 units.
pub fn cut(text: &str, n: usize) -> String {
    if text.len() <= n {
        return text.to_string();
    }
    let units: Vec<u16> = text.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

/// The order of `Array.prototype.sort()` on strings.
pub fn compare(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `Math.round`.
pub fn round(n: f64) -> i64 {
    (n + 0.5).floor() as i64
}

/// `Number(text)`; `NaN` for what is not a number.
pub fn number(text: &str) -> f64 {
    let text = trim(text);
    if text.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(digits) = text.strip_prefix(prefix) {
            return if digits.starts_with(['+', '-']) { f64::NAN } else { u64::from_str_radix(digits, radix).map_or(f64::NAN, |n| n as f64) };
        }
    }
    match text {
        "Infinity" | "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        _ if text.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-')) => text.parse().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

/// `Number(value)` of a JSON value, `undefined` (absent) included as `NaN`.
pub fn number_of(value: Option<&Value>) -> f64 {
    match value {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => number(s),
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        _ => f64::NAN,
    }
}

/// `Date.parse` of the ISO forms (and of SQLite's, with a space); without an
/// offset a date is UTC and a time is local, as the standard wants.
pub fn date_parse(text: &str) -> Option<i64> {
    if let Ok(at) = DateTime::parse_from_rfc3339(text) {
        return Some(at.timestamp_millis());
    }
    for (format, date_only) in [("%Y-%m-%d", true), ("%Y-%m", true)] {
        let full = if format == "%Y-%m" { format!("{text}-01") } else { text.to_string() };
        if date_only && text.len() <= 10 {
            if let Ok(day) = NaiveDate::parse_from_str(&full, "%Y-%m-%d") {
                return Some(day.and_time(chrono::NaiveTime::MIN).and_utc().timestamp_millis());
            }
        }
    }
    for format in ["%Y-%m-%dT%H:%M%:z", "%Y-%m-%d %H:%M:%S%.f%:z"] {
        if let Ok(at) = DateTime::parse_from_str(&text.replace('Z', "+00:00"), format) {
            return Some(at.timestamp_millis());
        }
    }
    for format in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%d %H:%M"] {
        if let Ok(at) = NaiveDateTime::parse_from_str(text, format) {
            return Local.from_local_datetime(&at).earliest().map(|t| t.timestamp_millis());
        }
    }
    None
}

/// `n.toFixed(3)`: a tie goes up, where Rust rounds it to even.
pub fn fixed3(n: f64) -> String {
    let exact = format!("{n:.60}");
    let Some(dot) = exact.find('.') else { return exact };
    let up = exact.as_bytes().get(dot + 4).is_some_and(|d| *d >= b'5');
    let kept = exact[..dot].to_string() + &exact[dot + 1..dot + 4];
    let scaled = kept.parse::<u128>().unwrap_or(0) + u128::from(up);
    format!("{}.{:03}", scaled / 1000, scaled % 1000)
}

/// `encodeURIComponent`.
pub fn encode_component(text: &str) -> String {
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

/// `${value}` of a JSON value, absent included.
pub fn show(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => topics_server_core::js::stringify(other),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strings_are_cut_by_utf16_units() {
        assert_eq!(cut("è già", 3), "è g");
        assert_eq!(cut("a🚀b", 3), "a🚀");
        assert_eq!(cut("abc", 9), "abc");
    }

    #[test]
    fn numbers_are_read_and_written_as_javascript_does() {
        assert_eq!(number(" 5 "), 5.0);
        assert_eq!(number("0x10"), 16.0);
        assert_eq!(number("1e3"), 1000.0);
        assert!(number("5s").is_nan() && number("inf").is_nan() && number("NaN").is_nan());
        assert_eq!(fixed3(0.0625), "0.063");
        assert_eq!(fixed3(1.0), "1.000");
        assert_eq!(fixed3(1.0 / 3.0), "0.333");
        assert_eq!(round(2.5), 3);
    }

    #[test]
    fn dates_are_utc_with_an_offset_or_without_a_time() {
        assert_eq!(date_parse("1970-01-02"), Some(86_400_000));
        assert_eq!(date_parse("1970-01-01T00:00:01.500Z"), Some(1500));
        assert_eq!(date_parse("1970-01-01T02:00+02:00"), Some(0));
        assert_eq!(date_parse("soon"), None);
    }
}
