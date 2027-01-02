//! The JavaScript behaviors the TypeScript of this area leans on.

use serde_json::Value;

fn is_js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// `String.prototype.trim`.
pub fn trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// `value.slice(0, max)`, counted in UTF-16 units. A pair cut in half becomes U+FFFD.
pub fn clip(s: &str, max: usize) -> String {
    let mut used = 0;
    let mut out = String::new();
    for c in s.chars() {
        if used + c.len_utf16() > max {
            if used < max {
                out.push('\u{fffd}');
            }
            break;
        }
        used += c.len_utf16();
        out.push(c);
    }
    out
}

pub fn length(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `typeof v === "string" ? v : ""`.
pub fn str_of(v: Option<&Value>) -> &str {
    v.and_then(Value::as_str).unwrap_or("")
}

/// `typeof v === "string" && v ? v : null`.
pub fn non_empty(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)
}

/// `String(v)`; `None` is `undefined`.
pub fn string_of(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items.iter().map(|i| if i.is_null() { String::new() } else { string_of(Some(i)) }).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

/// `Number(v)`; `None` is `undefined`.
pub fn number_of(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => number_of_text(s),
        Some(array @ Value::Array(_)) => number_of_text(&string_of(Some(array))),
        Some(Value::Object(_)) => f64::NAN,
    }
}

pub fn number_of_text(s: &str) -> f64 {
    let t = trim(s);
    if t.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if t.len() > 2 && t.get(..2).is_some_and(|p| p.eq_ignore_ascii_case(prefix)) {
            let digits = &t[2..];
            return if digits.chars().all(|c| c.is_digit(radix)) {
                digits.chars().fold(0.0, |n, c| n * f64::from(radix) + f64::from(c.to_digit(radix).unwrap_or(0)))
            } else {
                f64::NAN
            };
        }
    }
    let unsigned = t.strip_prefix(['+', '-']).unwrap_or(t);
    if unsigned == "Infinity" {
        return if t.starts_with('-') { f64::NEG_INFINITY } else { f64::INFINITY };
    }
    if !unsigned.starts_with(|c: char| c.is_ascii_digit() || c == '.') {
        return f64::NAN;
    }
    t.parse().unwrap_or(f64::NAN)
}

// ---- Date.parse ------------------------------------------------------------

const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MAX_TIME: f64 = 8.64e15;

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn utc_ms(y: i64, m: i64, d: i64, h: i64, mi: i64, s: i64, ms: i64) -> i64 {
    days_from_civil(y, m, 1).saturating_add(d - 1) * 86_400_000 + h * 3_600_000 + mi * 60_000 + s * 1000 + ms
}

/// How far the machine's clock is ahead of UTC at `ms`.
#[cfg(unix)]
fn local_offset(ms: i64) -> i64 {
    let secs = ms.div_euclid(1000) as libc::time_t;
    // SAFETY: `tm` is plain data, and both calls only read and write what is passed.
    unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&secs, &mut tm).is_null() {
            return 0;
        }
        (tm.tm_gmtoff as i64) * 1000
    }
}

/// A time with no zone is the server's local time. Around a clock change, an hour
/// that happens twice is the first one and an hour that does not exist moves on.
#[cfg(unix)]
#[allow(clippy::too_many_arguments)]
fn local_ms(y: i64, m: i64, d: i64, h: i64, mi: i64, s: i64, ms: i64) -> i64 {
    let wall = utc_ms(y, m, d, h, mi, s, ms);
    let (before, after) = (local_offset(wall - 86_400_000), local_offset(wall + 86_400_000));
    let (first, second) = (wall - before, wall - after);
    if local_offset(first) != before && local_offset(second) == after {
        second
    } else {
        first
    }
}

#[cfg(not(unix))]
#[allow(clippy::too_many_arguments)]
fn local_ms(y: i64, m: i64, d: i64, h: i64, mi: i64, s: i64, ms: i64) -> i64 {
    utc_ms(y, m, d, h, mi, s, ms)
}

fn digits(s: &[u8], at: &mut usize) -> Option<(i64, usize)> {
    let start = *at;
    let mut n: i64 = 0;
    while let Some(c) = s.get(*at).filter(|c| c.is_ascii_digit()) {
        n = n.saturating_mul(10).saturating_add(i64::from(c - b'0'));
        *at += 1;
    }
    (*at > start).then(|| (n, *at - start))
}

fn fixed(s: &[u8], at: &mut usize, width: usize) -> Option<i64> {
    let (n, got) = digits(s, at)?;
    (got == width).then_some(n)
}

fn take(s: &[u8], at: &mut usize, c: u8) -> bool {
    let hit = s.get(*at) == Some(&c);
    if hit {
        *at += 1;
    }
    hit
}

/// The ISO forms of the language specification.
fn iso(s: &[u8]) -> Option<i64> {
    let mut at = 0;
    let year = match s.first() {
        Some(sign @ (b'+' | b'-')) => {
            at = 1;
            let y = fixed(s, &mut at, 6)?;
            if *sign == b'-' {
                -y
            } else {
                y
            }
        }
        _ => fixed(s, &mut at, 4)?,
    };
    let (mut month, mut day) = (1, 1);
    if take(s, &mut at, b'-') {
        month = fixed(s, &mut at, 2)?;
        if take(s, &mut at, b'-') {
            day = fixed(s, &mut at, 2)?;
        }
    }
    // Like JavaScriptCore: a day up to 31 rolls into the next month.
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    if at == s.len() {
        return Some(utc_ms(year, month, day, 0, 0, 0, 0));
    }
    if !(take(s, &mut at, b'T') || take(s, &mut at, b't') || take(s, &mut at, b' ')) {
        return None;
    }
    let hour = fixed(s, &mut at, 2)?;
    if !take(s, &mut at, b':') {
        return None;
    }
    let minute = fixed(s, &mut at, 2)?;
    let (mut second, mut milli) = (0, 0);
    if take(s, &mut at, b':') {
        second = fixed(s, &mut at, 2)?;
        if take(s, &mut at, b'.') {
            let start = at;
            digits(s, &mut at)?;
            for i in 0..3 {
                milli = milli * 10 + s.get(start + i).filter(|c| c.is_ascii_digit() && start + i < at).map_or(0, |c| i64::from(c - b'0'));
            }
        }
    }
    if hour > 24 || (hour == 24 && (minute, second, milli) != (0, 0, 0)) || minute > 59 || second > 59 {
        return None;
    }
    if at == s.len() {
        return Some(local_ms(year, month, day, hour, minute, second, milli));
    }
    let offset = if take(s, &mut at, b'Z') || take(s, &mut at, b'z') {
        0
    } else {
        let sign = if take(s, &mut at, b'+') {
            1
        } else if take(s, &mut at, b'-') {
            -1
        } else {
            return None;
        };
        let start = at;
        let (n, width) = digits(s, &mut at)?;
        let (h, m) = match width {
            4 => (n / 100, n % 100),
            2 if take(s, &mut at, b':') => (n, fixed(s, &mut at, 2)?),
            _ => {
                let _ = start;
                return None;
            }
        };
        if h > 23 || m > 59 {
            return None;
        }
        sign * (h * 60 + m)
    };
    (at == s.len()).then(|| utc_ms(year, month, day, hour, minute, second, milli) - offset * 60_000)
}

/// The free forms, as mail headers write dates.
fn loose(text: &str) -> Option<i64> {
    // Comments are dropped, commas and dashes between words separate.
    let mut bare = String::new();
    let mut depth = 0;
    for c in text.chars() {
        match c {
            '(' => depth += 1,
            ')' if depth > 0 => {
                depth -= 1;
                bare.push(' ');
            }
            _ if depth > 0 => {}
            ',' => bare.push(' '),
            _ => bare.push(c),
        }
    }
    let (mut day, mut month, mut year, mut time, mut zone): (Option<i64>, Option<i64>, Option<(i64, usize)>, Option<(i64, i64, i64)>, Option<i64>) = (None, None, None, None, None);
    let mut meridiem = None;
    for word in bare.split(is_js_space).filter(|w| !w.is_empty()) {
        let lower = word.to_ascii_lowercase();
        let first = lower.as_bytes().first().copied()?;
        if first.is_ascii_alphabetic() {
            if let Some(rest) = ["gmt", "utc", "ut", "z"].iter().find_map(|p| lower.strip_prefix(p)) {
                if rest.is_empty() {
                    zone = Some(0);
                    continue;
                }
                zone = Some(numeric_zone(rest)?);
                continue;
            }
            if let Some(offset) = [("est", -300), ("edt", -240), ("cst", -360), ("cdt", -300), ("mst", -420), ("mdt", -360), ("pst", -480), ("pdt", -420)].iter().find(|(n, _)| *n == lower) {
                zone = Some(offset.1);
                continue;
            }
            if lower == "am" || lower == "pm" {
                meridiem = Some(lower == "pm");
                continue;
            }
            let parts: Vec<&str> = lower.split('-').collect();
            if let Some(i) = MONTHS.iter().position(|m| parts[0].starts_with(m)) {
                month = Some(i as i64 + 1);
                continue;
            }
            // A day name, before anything else was read.
            if day.is_none() && month.is_none() && year.is_none() && time.is_none() {
                continue;
            }
            return None;
        }
        if first == b'+' || first == b'-' {
            zone = Some(numeric_zone(&lower)?);
            continue;
        }
        if lower.contains(':') {
            if time.is_some() {
                return None;
            }
            let at = lower.find(['+', '-', 'z']).unwrap_or(lower.len());
            let (clock, tail) = lower.split_at(at);
            let mut fields = clock.split(':');
            let h: i64 = fields.next()?.parse().ok()?;
            let m: i64 = fields.next()?.parse().ok()?;
            let s: i64 = match fields.next() {
                Some(s) => s.split('.').next()?.parse().ok()?,
                None => 0,
            };
            if fields.next().is_some() || !(0..=24).contains(&h) || !(0..=59).contains(&m) || !(0..=60).contains(&s) {
                return None;
            }
            time = Some((h, m, s));
            if tail == "z" {
                zone = Some(0);
            } else if !tail.is_empty() {
                zone = Some(numeric_zone(tail)?);
            }
            continue;
        }
        // `28-Nov-2026`, `11/28/2026`, or a plain number.
        for part in word.split(['-', '/']).filter(|p| !p.is_empty()) {
            if let Some(i) = MONTHS.iter().position(|m| part.to_ascii_lowercase().starts_with(m)) {
                month = Some(i as i64 + 1);
                continue;
            }
            let n: i64 = part.parse().ok()?;
            if word.contains('/') && month.is_none() && year.is_none() && part.len() >= 4 {
                year = Some((n, part.len()));
            } else if word.contains('/') && month.is_none() {
                month = Some(n);
            } else if day.is_none() && part.len() <= 2 {
                day = Some(n);
            } else if year.is_none() {
                year = Some((n, part.len()));
            } else {
                return None;
            }
        }
    }
    // Like JavaScriptCore: a missing year is 2001, a month and a year alone are the first.
    let month = month?;
    let day = day.or_else(|| year.map(|_| 1))?;
    let (mut year, width) = year.unwrap_or((2001, 4));
    if width <= 2 {
        year += if year < 50 { 2000 } else { 1900 };
    }
    let (mut h, m, s) = time.unwrap_or((0, 0, 0));
    if let Some(pm) = meridiem {
        if h > 12 {
            return None;
        }
        h = h % 12 + if pm { 12 } else { 0 };
    }
    if !(1..=12).contains(&month) || !(0..=31).contains(&day) || year.abs() > 275_760 {
        return None;
    }
    Some(match zone {
        Some(offset) => utc_ms(year, month, day, h, m, s, 0) - offset * 60_000,
        None => local_ms(year, month, day, h, m, s, 0),
    })
}

/// `+0100`, `-5`, `+01:00` in minutes.
fn numeric_zone(word: &str) -> Option<i64> {
    let sign = match word.as_bytes().first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let rest = &word[1..];
    let (h, m) = match rest.split_once(':') {
        Some((h, m)) => (h.parse::<i64>().ok()?, m.parse::<i64>().ok()?),
        None => {
            if rest.is_empty() || !rest.bytes().all(|c| c.is_ascii_digit()) {
                return None;
            }
            let n: i64 = rest.parse().ok()?;
            if rest.len() <= 2 {
                (n, 0)
            } else {
                (n / 100, n % 100)
            }
        }
    };
    (h.abs() <= 99).then_some(sign * (h * 60 + m))
}

/// A lone number, as JavaScriptCore reads it: a month of 2001, or a year.
fn bare_number(t: &str) -> Option<i64> {
    let n: i64 = t.bytes().all(|b| b.is_ascii_digit()).then(|| t.parse().ok()).flatten()?;
    let (year, month) = match n {
        0 => (2000, 1),
        1..=12 => (2001, n),
        13..=31 => return None,
        32..=49 => (2000 + n, 1),
        50..=99 => (1900 + n, 1),
        _ if n <= 275_760 => (n, 1),
        _ => return None,
    };
    Some(local_ms(year, month, 1, 0, 0, 0, 0))
}

/// `Date.parse`: epoch ms, `None` for `NaN`.
pub fn date_parse(text: &str) -> Option<i64> {
    let t = trim(text);
    if t.is_empty() || t.len() > 256 || !t.is_ascii() {
        return None;
    }
    iso(t.as_bytes()).or_else(|| bare_number(t)).or_else(|| loose(t)).filter(|ms| (*ms as f64).abs() <= MAX_TIME)
}

pub use topics_server_core::js::{iso_time, stringify};
