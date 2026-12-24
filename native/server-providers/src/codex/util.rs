//! JavaScript behaviours the codex files lean on.

use serde_json::{Map, Value};

/// The white space of `String.prototype.trim` and of `\s`: Rust's plus the BOM.
pub fn is_js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

pub fn trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// `s.slice(0, units)`, counted in UTF-16 code units. A pair cut in half is the
/// replacement character, which is what Bun's lone surrogate is stored as.
pub fn head_utf16(s: &str, units: usize) -> String {
    let mut used = 0;
    let mut out = String::new();
    for c in s.chars() {
        if used + c.len_utf16() > units {
            if used < units {
                out.push('\u{fffd}');
            }
            break;
        }
        used += c.len_utf16();
        out.push(c);
    }
    out
}

/// `JSON.stringify(value)`.
pub fn stringify(value: &Value) -> String {
    topics_server_core::js::stringify(value)
}

/// `String(value)`.
pub fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items.iter().map(|v| if v.is_null() { String::new() } else { js_string(Some(v)) }).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
        Some(Value::Number(n)) => topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN)),
        Some(other) => other.to_string(),
    }
}

/// `Object.entries`: integer keys first, then the others as written.
pub fn entries(map: &Map<String, Value>) -> Vec<(&String, &Value)> {
    let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
    let mut numbered: Vec<_> = map.iter().filter(|(k, _)| index(k).is_some()).collect();
    numbered.sort_by_key(|(k, _)| index(k));
    numbered.into_iter().chain(map.iter().filter(|(k, _)| index(k).is_none())).collect()
}

/// `Date.parse` of an ISO 8601 time with a zone, as Codex writes them.
pub fn parse_iso_ms(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    let num = |from: usize, len: usize| -> Option<i64> {
        let part = s.get(from..from + len)?;
        part.bytes().all(|c| c.is_ascii_digit()).then(|| part.parse().ok()).flatten()
    };
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let (y, mo, d) = (num(0, 4)?, num(5, 2)?, num(8, 2)?);
    let (h, mi, sec) = (num(11, 2)?, num(14, 2)?, num(17, 2)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 24 || mi > 59 || sec > 59 {
        return None;
    }
    let mut at = 19;
    let mut milli = 0;
    if b.get(at) == Some(&b'.') {
        at += 1;
        let digits = b[at..].iter().take_while(|c| c.is_ascii_digit()).count();
        if digits == 0 {
            return None;
        }
        milli = format!("{:0<3}", &s[at..at + digits.min(3)]).parse().ok()?;
        at += digits;
    }
    let offset = match &s[at..] {
        "Z" => 0,
        zone if zone.len() == 6 && (zone.starts_with('+') || zone.starts_with('-')) && zone.as_bytes()[3] == b':' => {
            let minutes = num(at + 1, 2)? * 60 + num(at + 4, 2)?;
            if zone.starts_with('-') { -minutes } else { minutes }
        }
        _ => return None,
    };
    Some((days_from_civil(y, mo, d) * 86_400 + h * 3600 + mi * 60 + sec - offset * 60) * 1000 + milli)
}

/// Days since 1970-01-01; an overflowing day rolls over, as in `Date.UTC`.
pub fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}
