//! Small pieces of JavaScript semantics the `turn` modules share.

use serde_json::Value;

/// Truthiness of a JSON value.
pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `String.prototype.trim`: Unicode white space plus the byte order mark,
/// without U+0085.
pub fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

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
    let bytes = text.as_bytes();
    let number = |from: usize, len: usize| -> Option<i64> {
        let part = bytes.get(from..from + len)?;
        part.iter().all(u8::is_ascii_digit).then(|| part.iter().fold(0, |n, d| n * 10 + i64::from(d - b'0')))
    };
    let sep = |at: usize, c: u8| bytes.get(at) == Some(&c);
    let (year, month, day) = (number(0, 4)?, number(5, 2)?, number(8, 2)?);
    if !sep(4, b'-') || !sep(7, b'-') || !(1..=12).contains(&month) {
        return None;
    }
    // As JavaScript: any day up to 31 is taken and rolls into the next month.
    if !(1..=31).contains(&day) {
        return None;
    }
    // Days from the civil date (Howard Hinnant).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let mut ms = (era * 146_097 + doe - 719_468) * 86_400_000;
    if bytes.len() == 10 {
        return Some(ms);
    }
    if !(sep(10, b'T') || sep(10, b' ')) || !sep(13, b':') {
        return None;
    }
    let (hour, minute) = (number(11, 2)?, number(14, 2)?);
    let mut at = 16;
    let mut second = 0;
    let mut milli = 0;
    if sep(at, b':') {
        second = number(at + 1, 2)?;
        at += 3;
        if sep(at, b'.') {
            at += 1;
            let start = at;
            while bytes.get(at).is_some_and(u8::is_ascii_digit) {
                if at - start < 3 {
                    milli += i64::from(bytes[at] - b'0') * [100, 10, 1][at - start];
                }
                at += 1;
            }
            if at == start {
                return None;
            }
        }
    }
    if hour > 24 || minute > 59 || second > 59 || (hour == 24 && (minute, second, milli) != (0, 0, 0)) {
        return None;
    }
    ms += hour * 3_600_000 + minute * 60_000 + second * 1000 + milli;
    match bytes.get(at) {
        None => Some(ms),
        Some(b'Z') if bytes.len() == at + 1 => Some(ms),
        Some(&sign @ (b'+' | b'-')) if bytes.len() == at + 6 && sep(at + 3, b':') => {
            let offset = number(at + 1, 2)? * 3_600_000 + number(at + 4, 2)? * 60_000;
            Some(if sign == b'+' { ms - offset } else { ms + offset })
        }
        _ => None,
    }
}
