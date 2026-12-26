//! The few rules of JavaScript the Bun server leaned on without saying so:
//! UTF-16 slices, `String(x)`, truthiness, `trim`, `localeCompare`, ISO dates.

use std::cmp::Ordering;

use serde_json::Value;

/// `s.slice(0, units)`: the length counts UTF-16 units. Where Bun would keep
/// half of a surrogate pair this writes U+FFFD, since a `String` cannot hold it.
pub(crate) fn head(s: &str, units: usize) -> String {
    let mut out = String::new();
    let mut used = 0;
    for c in s.chars() {
        let next = used + c.len_utf16();
        if next > units {
            if used < units {
                out.push('\u{FFFD}');
            }
            break;
        }
        out.push(c);
        used = next;
    }
    out
}

fn is_space(c: char) -> bool {
    c == '\u{FEFF}' || (c.is_whitespace() && c != '\u{85}')
}

pub(crate) fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `s.split(/\s+/)`.
pub(crate) fn words(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = s;
    while let Some(at) = rest.find(is_space) {
        let (word, tail) = rest.split_at(at);
        out.push(word);
        rest = tail.trim_start_matches(is_space);
    }
    out.push(rest);
    out
}

pub(crate) fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `String(v)` of a value that came out of `JSON.parse`; `None` is `undefined`.
pub(crate) fn string(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => match n.as_f64() {
            Some(f) if f.fract() == 0.0 && f.abs() < 1e15 => format!("{}", f as i64),
            _ => n.to_string(),
        },
        Some(Value::Array(items)) => {
            let parts: Vec<String> = items.iter().map(|i| if i.is_null() { String::new() } else { string(Some(i)) }).collect();
            parts.join(",")
        }
        Some(Value::Object(_)) => "[object Object]".into(),
        Some(other) => other.to_string(),
    }
}

/// `v ?? fallback`, then `String(..)`.
pub(crate) fn string_or(v: Option<&Value>, fallback: &str) -> String {
    match v {
        None | Some(Value::Null) => fallback.into(),
        some => string(some),
    }
}

/// `Number(text)`, with every non-finite answer read as `None`.
pub(crate) fn number(text: &str) -> Option<f64> {
    let t = trim(text);
    if t.is_empty() {
        return Some(0.0);
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(digits) = t.strip_prefix(prefix) {
            return u64::from_str_radix(digits, radix).ok().filter(|_| !digits.starts_with('+')).map(|n| n as f64);
        }
    }
    t.parse::<f64>().ok().filter(|n| n.is_finite())
}

/// `encodeURIComponent`.
pub(crate) fn encode_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(char::from(b));
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// `a.localeCompare(b)` for account names: punctuation, digits, letters without
/// case, then lower case before upper (the root collation of ICU on ASCII).
pub(crate) fn locale_compare(a: &str, b: &str) -> Ordering {
    const PUNCT: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    let weight = |c: char| -> (u8, u32) {
        if is_space(c) {
            (0, u32::from(c))
        } else if let Some(at) = PUNCT.find(c) {
            (1, at as u32)
        } else if c.is_ascii_digit() {
            (2, u32::from(c))
        } else {
            (3, u32::from(c.to_lowercase().next().unwrap_or(c)))
        }
    };
    a.chars().map(weight).cmp(b.chars().map(weight)).then_with(|| a.chars().map(char::is_uppercase).cmp(b.chars().map(char::is_uppercase)))
}

/// Days since 1970-01-01 of a civil date, and back (Howard Hinnant's algorithms).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}

/// `new Date(ms).toISOString()`.
pub(crate) fn iso(ms: i64) -> String {
    let z = ms.div_euclid(86_400_000) + 719_468;
    let t = ms.rem_euclid(86_400_000);
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z", t / 3_600_000, t / 60_000 % 60, t / 1000 % 60, t % 1000)
}

/// `Date.parse` of an ISO 8601 text, the only form the usage endpoint writes.
/// A time with no offset reads as UTC.
pub(crate) fn parse_iso(text: &str) -> Option<i64> {
    static ISO: std::sync::LazyLock<Option<regex::Regex>> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:T([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?(Z|[+-][0-9]{2}:[0-9]{2})?)?$").ok()
    });
    let c = ISO.as_ref()?.captures(text)?;
    let n = |i: usize| c.get(i).map_or(Some(0), |m| m.as_str().parse::<i64>().ok());
    let (y, mo, d, h, mi, s) = (n(1)?, n(2)?, n(3)?, n(4)?, n(5)?, n(6)?);
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let last = match mo {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => return None,
    };
    if !(1..=last).contains(&d) || h > 23 || mi > 59 || s > 59 {
        return None;
    }
    let millis = c.get(7).map_or(0, |m| format!("{:0<3}", m.as_str()).chars().take(3).collect::<String>().parse::<i64>().unwrap_or(0));
    let offset = match c.get(8).map(|m| m.as_str()) {
        None | Some("Z") => 0,
        Some(o) => {
            let (hours, minutes) = o.get(1..)?.split_once(':')?;
            let total = hours.parse::<i64>().ok()? * 60 + minutes.parse::<i64>().ok()?;
            if o.starts_with('-') { -total } else { total }
        }
    };
    Some(days_from_civil(y, mo, d) * 86_400_000 + (h * 60 + mi - offset) * 60_000 + s * 1000 + millis)
}

/// `Math.round(ms / 60_000)`.
pub(crate) fn minutes(ms: i64) -> i64 {
    ms.saturating_add(30_000).div_euclid(60_000)
}
