//! The JavaScript behaviors the TypeScript of this area leans on.

use serde_json::Value;

use topics_server_js::is_space as is_js_space;

pub use topics_server_js::js_trim as trim;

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

pub use topics_server_js::string_or_undefined as string_of;

pub use topics_server_js::to_number as number_of;

pub use topics_server_js::string_to_number as number_of_text;

// ---- Date.parse ------------------------------------------------------------

const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MAX_TIME: f64 = 8.64e15;

use topics_server_js::days_from_civil;

fn utc_ms(y: i64, m: i64, d: i64, h: i64, mi: i64, s: i64, ms: i64) -> i64 {
    days_from_civil(y, m, 1).saturating_add(d - 1) * 86_400_000 + h * 3_600_000 + mi * 60_000 + s * 1000 + ms
}

/// The ISO forms of the language specification.
fn local_ms(y: i64, m: i64, d: i64, h: i64, mi: i64, s: i64, ms: i64) -> i64 {
    let wall = utc_ms(y, m, d, h, mi, s, ms);
    topics_server_js::local_instant(wall).unwrap_or(wall)
}

fn iso(text: &str) -> Option<i64> {
    let date = topics_server_js::parse_iso(text)?;
    date.instant_or(topics_server_js::local_instant)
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
    iso(t).or_else(|| bare_number(t)).or_else(|| loose(t)).filter(|ms| (*ms as f64).abs() <= MAX_TIME)
}

pub use topics_server_core::js::{iso_time, stringify};
