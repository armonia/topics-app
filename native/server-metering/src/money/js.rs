//! The JavaScript behaviours the sums and the texts depend on.


use chrono::NaiveDate;
use serde_json::{Map, Value};
use topics_server_core::js;
use topics_server_core::rusqlite::types::{Value as Sql, ValueRef};
use topics_server_core::rusqlite::Row;

pub use js::{iso_time, number};

pub fn now_ms() -> f64 {
    topics_server_js::now_ms() as f64
}

/// `new Date(ms).toISOString()`.
pub fn iso(ms: f64) -> String {
    iso_time(ms.trunc() as i64)
}

/// `Math.round`: halves go up.
pub fn round(x: f64) -> f64 {
    let floor = x.floor();
    if x - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

pub fn round1(x: f64) -> f64 {
    round(x * 10.0) / 10.0
}

/// A finite number above zero, or 0.
pub fn positive(x: f64) -> f64 {
    if x.is_finite() && x > 0.0 {
        x
    } else {
        0.0
    }
}

/// `typeof v === "number"` and above zero, or 0.
pub fn positive_of(v: &Value) -> f64 {
    v.as_f64().map_or(0.0, positive)
}

pub use topics_server_js::truthy;

/// A string that is there and not empty.
pub fn filled(s: Option<&str>) -> Option<&str> {
    s.filter(|s| !s.is_empty())
}

/// `Number(v)` for the strings and numbers that reach this crate.
pub fn to_number(v: &Value) -> f64 {
    topics_server_js::to_number(Some(v))
}

/// A float as JSON holds it: `null` when not finite, an integer when it is one.
pub fn num(x: f64) -> Value {
    if x.is_finite() && x.fract() == 0.0 && x.abs() < 9e15 {
        Value::from(x as i64)
    } else {
        serde_json::Number::from_f64(x).map_or(Value::Null, Value::Number)
    }
}

pub fn opt_num(x: Option<f64>) -> Value {
    x.map_or(Value::Null, num)
}

/// An object with its keys in the order written.
pub fn object(entries: impl IntoIterator<Item = (&'static str, Value)>) -> Map<String, Value> {
    entries.into_iter().map(|(k, v)| (k.to_string(), v)).collect()
}

/// The first `units` UTF-16 units of `s` (`s.slice(0, units)`); a pair cut in two is dropped.
pub fn slice_utf16(s: &str, units: usize) -> &str {
    let mut used = 0;
    for (at, c) in s.char_indices() {
        used += c.len_utf16();
        if used > units {
            return &s[..at];
        }
    }
    s
}

pub use topics_server_js::to_fixed;

/// `JSON.parse`, lone surrogate escapes included (they become U+FFFD).
pub fn parse_json(text: &str) -> Option<Value> {
    match serde_json::from_str(text) {
        Ok(v) => Some(v),
        Err(_) if text.contains("\\ud") || text.contains("\\uD") => serde_json::from_str(&replace_lone_surrogates(text)).ok(),
        Err(_) => None,
    }
}

fn replace_lone_surrogates(text: &str) -> String {
    let unit = |at: usize| {
        let hex = text.get(at..at + 6)?.strip_prefix("\\u")?;
        u32::from_str_radix(hex, 16).ok()
    };
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    while let Some(c) = text[at..].chars().next() {
        if c != '\\' {
            out.push(c);
            at += c.len_utf8();
            continue;
        }
        match unit(at) {
            Some(high @ 0xd800..=0xdbff) if matches!(unit(at + 6), Some(0xdc00..=0xdfff)) => {
                let _ = high;
                out.push_str(&text[at..at + 12]);
                at += 12;
            }
            Some(0xd800..=0xdfff) => {
                out.push_str("\\ufffd");
                at += 6;
            }
            _ => {
                // Any other escape: the backslash and what follows it go together.
                let next = text[at + 1..].chars().next().map_or(0, char::len_utf8);
                out.push_str(&text[at..at + 1 + next]);
                at += 1 + next;
            }
        }
    }
    out
}

/// `Date.parse` for the shapes a date is stored in: ISO 8601 with or without a
/// zone, `YYYY-MM-DD HH:MM:SS` (local time) and a bare date (UTC). NaN otherwise.
pub fn parse_date(s: &str) -> f64 {
    parse_date_opt(s).map_or(f64::NAN, |ms| ms as f64)
}

fn parse_date_opt(s: &str) -> Option<i64> {
    topics_server_js::parse_iso(s)?.instant_or(topics_server_js::local_instant)
}

/// `Date.UTC`: the month counts from 0, a day past the end rolls over, years
/// below 100 are in the 1900s.
pub fn utc_ms(year: i64, month: u32, day: i64, hour: i64, minute: i64) -> Option<f64> {
    let year = if (0..100).contains(&year) { year + 1900 } else { year };
    let first = NaiveDate::from_ymd_opt(year as i32, month + 1, 1)?;
    let ms = first.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis();
    Some((ms + (day - 1) * 86_400_000 + hour * 3_600_000 + minute * 60_000) as f64)
}

// ── SQLite ──

/// A column as a number; NULL and text that is no number give 0.
pub fn column_f64(row: &Row<'_>, at: usize) -> topics_server_core::rusqlite::Result<f64> {
    Ok(column_opt_f64(row, at)?.unwrap_or(0.0))
}

pub fn column_opt_f64(row: &Row<'_>, at: usize) -> topics_server_core::rusqlite::Result<Option<f64>> {
    Ok(match row.get_ref(at)? {
        ValueRef::Integer(n) => Some(n as f64),
        ValueRef::Real(n) => Some(n),
        ValueRef::Text(t) => std::str::from_utf8(t).ok().and_then(|t| t.trim().parse().ok()),
        _ => None,
    })
}

pub fn column_text(row: &Row<'_>, at: usize) -> topics_server_core::rusqlite::Result<Option<String>> {
    Ok(match row.get_ref(at)? {
        ValueRef::Text(t) => Some(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Integer(n) => Some(n.to_string()),
        ValueRef::Real(n) => Some(number(n)),
        _ => None,
    })
}

/// A number bound as `bun:sqlite` binds it: an integer when it fits in 32 bits.
pub fn bind(x: f64) -> Sql {
    if x.fract() == 0.0 && x.abs() <= f64::from(i32::MAX) {
        Sql::Integer(x as i64)
    } else {
        Sql::Real(x)
    }
}

pub fn bind_opt(x: Option<f64>) -> Sql {
    x.map_or(Sql::Null, bind)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_are_read_as_javascript_reads_them() {
        assert_eq!(parse_date("2026-11-17T15:00:00.000Z"), 1_794_927_600_000.0);
        assert_eq!(parse_date("2026-11-17T15:00Z"), 1_794_927_600_000.0);
        assert_eq!(parse_date("2026-11-17T15:00:00+02:00"), 1_794_920_400_000.0);
        assert_eq!(parse_date("2026-11-17T15:00:00.123456Z"), 1_794_927_600_123.0);
        assert_eq!(parse_date("2026-11-17"), 1_794_873_600_000.0);
        assert!(parse_date("nonsense").is_nan() && parse_date("").is_nan());
    }

    #[test]
    fn rounding_and_fixed_decimals_are_those_of_javascript() {
        assert_eq!((round(2.5), round(-2.5), round(0.499_999_999_999_999_94)), (3.0, -2.0, 0.0));
        assert_eq!(to_fixed(0.03125, 4), "0.0313");
        assert_eq!(to_fixed(0.00005, 4), "0.0001");
        assert_eq!(to_fixed(9.99999, 4), "10.0000");
        assert_eq!(to_fixed(1.005, 2), "1.00");
    }
}
