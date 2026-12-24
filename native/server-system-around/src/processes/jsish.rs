//! The few JavaScript behaviours the translated modules depend on.

use chrono::{Duration, Local, NaiveDate, NaiveDateTime, TimeZone};

/// `String.prototype.length`.
pub fn len16(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// `s.slice(0, n)` in UTF-16 units, without a character cut in half.
pub fn head16_whole(s: &str, n: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        units += c.len_utf16();
        if units > n {
            return &s[..i];
        }
    }
    s
}

/// `s.slice(0, n)` as it reaches the wire and the database: the half of a
/// character left at the cut is written as U+FFFD (a defect of Bun, kept).
pub fn head16(s: &str, n: usize) -> String {
    let whole = head16_whole(s, n);
    let mut out = whole.to_string();
    if whole.len() < s.len() && len16(whole) < n {
        out.push('\u{fffd}');
    }
    out
}

/// What `\s` and `trim()` treat as white space.
pub fn is_js_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

pub fn trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

pub fn trim_end(s: &str) -> &str {
    s.trim_end_matches(is_js_space)
}

/// `s.replace(/\s+/g, " ")`.
pub fn collapse_spaces(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_space = false;
    for c in s.chars() {
        if is_js_space(c) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    out
}

/// `Number.prototype.toFixed` of a finite number below 1e21: ties go away from zero.
pub fn to_fixed(n: f64, digits: usize) -> String {
    // Sixty decimals print the exact binary value of every number met here.
    let exact = format!("{:.60}", n.abs());
    let dot = exact.find('.').unwrap_or(exact.len());
    let mut kept: Vec<u8> = exact[..dot].bytes().chain(exact[dot + 1..].bytes().take(digits)).collect();
    if exact.as_bytes().get(dot + 1 + digits).is_some_and(|d| *d >= b'5') {
        let mut i = kept.len();
        loop {
            if i == 0 {
                kept.insert(0, b'1');
                break;
            }
            i -= 1;
            if kept[i] == b'9' {
                kept[i] = b'0';
            } else {
                kept[i] += 1;
                break;
            }
        }
    }
    let int = kept.len() - digits;
    let mut out = String::new();
    if n < 0.0 {
        out.push('-');
    }
    out.extend(kept[..int].iter().map(|b| *b as char));
    if digits > 0 {
        out.push('.');
        out.extend(kept[int..].iter().map(|b| *b as char));
    }
    out
}

/// `Math.round`.
pub fn round(n: f64) -> f64 {
    (n + 0.5).floor()
}

/// `new Date(year, month0, day, h, m, s).getTime()`: local time, overflowing fields roll over.
pub fn local_time_ms(year: i32, month0: u32, day: i64, h: i64, m: i64, s: i64) -> Option<i64> {
    let year = if (0..=99).contains(&year) { year + 1900 } else { year };
    let first = NaiveDate::from_ymd_opt(year, month0 + 1, 1)?.and_hms_opt(0, 0, 0)?;
    let naive = first.checked_add_signed(Duration::days(day - 1) + Duration::hours(h) + Duration::minutes(m) + Duration::seconds(s))?;
    local_ms(naive)
}

fn local_ms(naive: NaiveDateTime) -> Option<i64> {
    Local
        .from_local_datetime(&naive)
        .earliest()
        // A time skipped by the clocks going forward lands one hour later.
        .or_else(|| Local.from_local_datetime(&(naive + Duration::hours(1))).earliest())
        .map(|d| d.timestamp_millis())
}

/// `Date.parse` for the shapes the server writes: ISO 8601 with a zone, without
/// one (local time), a bare date (UTC). Anything else is `None` (`NaN`).
pub fn parse_date(text: &str) -> Option<i64> {
    if let Ok(d) = chrono::DateTime::parse_from_rfc3339(text) {
        return Some(d.timestamp_millis());
    }
    for format in ["%Y-%m-%dT%H:%M%#z", "%Y-%m-%dT%H:%M:%S%.f%#z", "%Y-%m-%d %H:%M:%S%.f%#z"] {
        if let Ok(d) = chrono::DateTime::parse_from_str(&text.replace('Z', "+00:00"), format) {
            return Some(d.timestamp_millis());
        }
    }
    for format in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%d %H:%M"] {
        if let Ok(d) = NaiveDateTime::parse_from_str(text, format) {
            return local_ms(d);
        }
    }
    let date = NaiveDate::parse_from_str(text.strip_suffix('Z').unwrap_or(text), "%Y-%m-%d").ok()?;
    Some(date.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis())
}
