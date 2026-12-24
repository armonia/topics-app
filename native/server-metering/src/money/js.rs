//! The JavaScript behaviours the sums and the texts depend on.

use std::time::{SystemTime, UNIX_EPOCH};

use chrono::{Local, NaiveDate, TimeZone};
use serde_json::{Map, Value};
use topics_server_core::js;
use topics_server_core::rusqlite::types::{Value as Sql, ValueRef};
use topics_server_core::rusqlite::Row;

pub use js::{iso_time, number};

pub fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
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

/// JavaScript truthiness.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// A string that is there and not empty.
pub fn filled(s: Option<&str>) -> Option<&str> {
    s.filter(|s| !s.is_empty())
}

/// `Number(v)` for the strings and numbers that reach this crate.
pub fn to_number(v: &Value) -> f64 {
    match v {
        Value::Null => 0.0,
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => {
            let s = s.trim();
            let radix = |prefix: &str, radix: u32| {
                s.strip_prefix(prefix)
                    .or_else(|| s.strip_prefix(&prefix.to_uppercase()))
                    .map(|d| u64::from_str_radix(d, radix).map_or(f64::NAN, |n| n as f64))
            };
            if s.is_empty() {
                0.0
            } else if let Some(n) = radix("0x", 16).or_else(|| radix("0o", 8)).or_else(|| radix("0b", 2)) {
                n
            } else if s.chars().all(|c| c.is_ascii_digit() || "+-.eE".contains(c)) {
                s.parse().unwrap_or(f64::NAN)
            } else {
                match s {
                    "Infinity" | "+Infinity" => f64::INFINITY,
                    "-Infinity" => f64::NEG_INFINITY,
                    _ => f64::NAN,
                }
            }
        }
        _ => f64::NAN,
    }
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

/// `x.toFixed(digits)`: rounds the exact binary value, ties away from zero.
pub fn to_fixed(x: f64, digits: usize) -> String {
    if !x.is_finite() || x.abs() >= 1e21 {
        return number(x);
    }
    // 1080 decimals write any double exactly.
    let exact = format!("{:.1080}", x.abs());
    let dot = exact.find('.').unwrap_or(exact.len());
    let mut kept: Vec<u8> = exact.bytes().take(dot + 1 + digits).collect();
    let next = exact.as_bytes().get(dot + 1 + digits).copied().unwrap_or(b'0');
    if next >= b'5' {
        let mut at = kept.len();
        loop {
            if at == 0 {
                kept.insert(0, b'1');
                break;
            }
            at -= 1;
            match kept[at] {
                b'.' => {}
                b'9' => kept[at] = b'0',
                d => {
                    kept[at] = d + 1;
                    break;
                }
            }
        }
    }
    let mut out = String::from_utf8_lossy(&kept).into_owned();
    if out.ends_with('.') {
        out.pop();
    }
    if x < 0.0 {
        out.insert(0, '-');
    }
    out
}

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

fn digits(s: &str, at: usize, n: usize) -> Option<i64> {
    let part = s.get(at..at + n)?;
    part.bytes().all(|b| b.is_ascii_digit()).then(|| part.parse().ok())?
}

/// `Date.parse` for the shapes a date is stored in: ISO 8601 with or without a
/// zone, `YYYY-MM-DD HH:MM:SS` (local time) and a bare date (UTC). NaN otherwise.
pub fn parse_date(s: &str) -> f64 {
    parse_date_opt(s).map_or(f64::NAN, |ms| ms as f64)
}

fn parse_date_opt(s: &str) -> Option<i64> {
    let year = digits(s, 0, 4)?;
    let b = s.as_bytes();
    let (mut month, mut day, mut at) = (1, 1, 4);
    if b.get(at) == Some(&b'-') {
        month = digits(s, at + 1, 2)?;
        at += 3;
        if b.get(at) == Some(&b'-') {
            day = digits(s, at + 1, 2)?;
            at += 3;
        }
    }
    let date = NaiveDate::from_ymd_opt(year as i32, month as u32, 1)?;
    if !(1..=31).contains(&day) {
        return None;
    }
    let date = date.checked_add_signed(chrono::Duration::days(day - 1))?;
    if at == s.len() {
        return Some(date.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis());
    }
    if !matches!(b.get(at), Some(b'T' | b't' | b' ')) {
        return None;
    }
    let hour = digits(s, at + 1, 2)?;
    if b.get(at + 3) != Some(&b':') {
        return None;
    }
    let minute = digits(s, at + 4, 2)?;
    at += 6;
    let (mut second, mut milli) = (0, 0);
    if b.get(at) == Some(&b':') {
        second = digits(s, at + 1, 2)?;
        at += 3;
        if b.get(at) == Some(&b'.') {
            at += 1;
            let start = at;
            while b.get(at).is_some_and(u8::is_ascii_digit) {
                if at - start < 3 {
                    milli += i64::from(b[at] - b'0') * [100, 10, 1][at - start];
                }
                at += 1;
            }
            if at == start {
                return None;
            }
        }
    }
    if minute > 59 || second > 59 || hour > 24 || (hour == 24 && (minute | second) != 0) || milli > 999 {
        return None;
    }
    let time = date.and_hms_opt(0, 0, 0)? + chrono::Duration::milliseconds(hour * 3_600_000 + minute * 60_000 + second * 1000 + milli);
    let utc = time.and_utc().timestamp_millis();
    match &s[at..] {
        "" => Local.from_local_datetime(&time).earliest().map(|t| t.timestamp_millis()),
        "Z" | "z" => Some(utc),
        zone => {
            let sign = match zone.as_bytes().first() {
                Some(b'+') => 1,
                Some(b'-') => -1,
                _ => return None,
            };
            let h = digits(zone, 1, 2)?;
            let m = match zone.len() {
                3 => 0,
                5 => digits(zone, 3, 2)?,
                6 if zone.as_bytes()[3] == b':' => digits(zone, 4, 2)?,
                _ => return None,
            };
            Some(utc - sign * (h * 60 + m) * 60_000)
        }
    }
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
