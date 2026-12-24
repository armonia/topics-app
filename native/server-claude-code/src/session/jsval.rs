//! JavaScript semantics the Bun code relies on for values from outside.

use serde_json::Value;

pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// `a === b` for two values parsed apart: objects are never the same reference.
pub fn strict_eq(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) | (Some(Value::Null), Some(Value::Null)) => true,
        (Some(Value::Bool(a)), Some(Value::Bool(b))) => a == b,
        (Some(Value::Number(a)), Some(Value::Number(b))) => a.as_f64() == b.as_f64(),
        (Some(Value::String(a)), Some(Value::String(b))) => a == b,
        _ => false,
    }
}

/// `String(v)`; `None` is `undefined`.
pub fn string(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a
            .iter()
            .map(|x| if x.is_null() { String::new() } else { string(Some(x)) })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

/// White space as `trim` and `\s` see it.
pub fn is_space(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
        | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `s.length`.
pub fn len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `s.slice(0, n)`; a surrogate pair cut in half becomes U+FFFD.
pub fn head(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

/// `JSON.parse`, also for the lone surrogate escapes JavaScript accepts.
pub fn parse(text: &str) -> Option<Value> {
    match serde_json::from_str(text) {
        Ok(v) => Some(v),
        Err(_) if text.contains("\\u") => serde_json::from_str(&without_lone_surrogates(text)).ok(),
        Err(_) => None,
    }
}

fn without_lone_surrogates(text: &str) -> String {
    let bytes = text.as_bytes();
    let unit = |at: usize| -> Option<u32> {
        if bytes.get(at) != Some(&b'\\') || bytes.get(at + 1) != Some(&b'u') {
            return None;
        }
        let hex = std::str::from_utf8(bytes.get(at + 2..at + 6)?).ok()?;
        u32::from_str_radix(hex, 16).ok()
    };
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if let Some(u) = unit(i) {
            let high = (0xd800..0xdc00).contains(&u);
            let paired = high && unit(i + 6).is_some_and(|l| (0xdc00..0xe000).contains(&l));
            if paired {
                out.extend_from_slice(&bytes[i..i + 12]);
                i += 12;
            } else if high || (0xdc00..0xe000).contains(&u) {
                out.extend_from_slice(b"\\ufffd");
                i += 6;
            } else {
                out.extend_from_slice(&bytes[i..i + 6]);
                i += 6;
            }
        } else if bytes[i] == b'\\' && i + 1 < bytes.len() {
            out.extend_from_slice(&bytes[i..i + 2]);
            i += 2;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `Date.parse` for the ISO 8601 forms (the ones transcripts and rows hold);
/// `None` is `NaN`. A date and time without offset is local time.
pub fn date_parse(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    let mut at = 0usize;
    let num = |at: &mut usize, n: usize| -> Option<i64> {
        let part = b.get(*at..*at + n)?;
        if !part.iter().all(u8::is_ascii_digit) {
            return None;
        }
        *at += n;
        std::str::from_utf8(part).ok()?.parse().ok()
    };
    let eat = |at: &mut usize, c: u8| -> bool {
        let hit = b.get(*at) == Some(&c);
        *at += usize::from(hit);
        hit
    };
    let sign = match b.first() {
        Some(b'+') => 1,
        Some(b'-') => -1,
        _ => 0,
    };
    let year = if sign != 0 {
        at = 1;
        sign * num(&mut at, 6)?
    } else {
        num(&mut at, 4)?
    };
    let (mut month, mut day) = (1, 1);
    if eat(&mut at, b'-') {
        month = num(&mut at, 2)?;
        if eat(&mut at, b'-') {
            day = num(&mut at, 2)?;
        }
    }
    let (mut hour, mut minute, mut second, mut milli) = (0, 0, 0, 0);
    let mut offset: Option<i64> = Some(0);
    if eat(&mut at, b'T') || eat(&mut at, b' ') {
        hour = num(&mut at, 2)?;
        if !eat(&mut at, b':') {
            return None;
        }
        minute = num(&mut at, 2)?;
        if eat(&mut at, b':') {
            second = num(&mut at, 2)?;
            if eat(&mut at, b'.') {
                let start = at;
                while b.get(at).is_some_and(u8::is_ascii_digit) {
                    at += 1;
                }
                if at == start {
                    return None;
                }
                let digits = format!("{:0<3}", s.get(start..at.min(start + 3))?);
                milli = digits.parse().ok()?;
            }
        }
        offset = if eat(&mut at, b'Z') {
            Some(0)
        } else if matches!(b.get(at), Some(b'+' | b'-')) {
            let neg = b[at] == b'-';
            at += 1;
            let h = num(&mut at, 2)?;
            eat(&mut at, b':');
            let m = num(&mut at, 2)?;
            if h > 23 || m > 59 {
                return None;
            }
            Some((h * 60 + m) * 60_000 * if neg { -1 } else { 1 })
        } else {
            None
        };
    }
    let in_range = (1..=12).contains(&month)
        && (1..=31).contains(&day)
        && (hour < 24 || (hour == 24 && minute == 0 && second == 0 && milli == 0))
        && minute < 60
        && second < 60;
    if at != b.len() || !in_range {
        return None;
    }
    // Days from the civil date (Howard Hinnant's algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let utc = days * 86_400_000 + hour * 3_600_000 + minute * 60_000 + second * 1000 + milli;
    match offset {
        Some(o) => Some(utc - o),
        None => Some(utc - local_offset_ms(utc)),
    }
}

#[cfg(unix)]
fn local_offset_ms(utc: i64) -> i64 {
    let secs = utc.div_euclid(1000) as libc::time_t;
    // SAFETY: `tm` is plain data and `localtime_r` only writes into it.
    unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&secs, &mut tm).is_null() {
            return 0;
        }
        tm.tm_gmtoff as i64 * 1000
    }
}

#[cfg(not(unix))]
fn local_offset_ms(_utc: i64) -> i64 {
    0
}
