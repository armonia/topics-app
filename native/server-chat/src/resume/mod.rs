pub mod boot_native_turns;
pub mod boot_partial_sweep;
pub mod native_chat_lock;
pub mod native_chat_sweep;
pub mod worktree_salvage;
pub mod open_questions;
pub mod permission_bridge;
pub mod permission_paint;
pub mod person_key_approval;
pub mod plan_approval;
pub mod question_outlives_asker;
pub mod resume_gate;
pub mod resume_notices;
pub mod resume_sweep_clock;
pub mod ripresa_boot;
pub mod shared_open_questions;
pub mod shared_parked_question;
pub mod shared_permission_decision;
pub mod shared_question_prose;
pub mod side_question;
pub mod stale_stream_sweep;
pub mod stale_streams;

use topics_server_core::rusqlite::types::Value as SqlValue;

/// `String.prototype.trim`: the white space of JavaScript.
pub(crate) fn js_space(c: char) -> bool {
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}

pub(crate) fn js_trim(text: &str) -> &str {
    text.trim_matches(js_space)
}

/// `text.slice(0, units)`, counted in UTF-16 units as JavaScript does. A cut
/// through a surrogate pair leaves what Bun ends up storing: U+FFFD.
pub(crate) fn js_prefix(text: &str, units: usize) -> String {
    let mut used = 0;
    let mut out = String::new();
    for c in text.chars() {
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

/// `Math.round`.
pub(crate) fn js_round(value: f64) -> i64 {
    (value + 0.5).floor() as i64
}

/// `Date.parse` of the ISO forms the server writes; NaN for anything else. A
/// time with no zone is read as UTC.
pub fn parse_time(text: &str) -> f64 {
    let bytes = text.as_bytes();
    let number = |from: usize, len: usize| -> Option<i64> {
        let part = bytes.get(from..from + len)?;
        part.iter().try_fold(0i64, |n, b| b.is_ascii_digit().then(|| n * 10 + i64::from(b - b'0')))
    };
    let parsed = (|| {
        let (year, month, day) = (number(0, 4)?, number(5, 2)?, number(8, 2)?);
        if bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
            return None;
        }
        let (mut hour, mut minute, mut second, mut milli, mut offset) = (0, 0, 0, 0, 0);
        let mut at = 10;
        if matches!(bytes.get(at), Some(b'T' | b' ')) {
            hour = number(11, 2)?;
            minute = number(14, 2)?;
            at = 16;
            if bytes.get(at) == Some(&b':') {
                second = number(17, 2)?;
                at = 19;
            }
            if bytes.get(at) == Some(&b'.') {
                at += 1;
                let start = at;
                while bytes.get(at).is_some_and(u8::is_ascii_digit) {
                    if at - start < 3 {
                        milli = milli * 10 + i64::from(bytes[at] - b'0');
                    }
                    at += 1;
                }
                for _ in (at - start)..3 {
                    milli *= 10;
                }
            }
            match bytes.get(at) {
                Some(b'Z') => at += 1,
                Some(sign @ (b'+' | b'-')) => {
                    let minutes = number(at + 1, 2)? * 60 + number(at + 4, 2)?;
                    offset = if *sign == b'+' { minutes } else { -minutes };
                    at += 6;
                }
                _ => {}
            }
        }
        if at != bytes.len() || hour > 24 || minute > 59 || second > 59 {
            return None;
        }
        // Days from civil (Howard Hinnant's algorithm).
        let y = if month <= 2 { year - 1 } else { year };
        let era = y.div_euclid(400);
        let yoe = y - era * 400;
        let mp = (month + 9) % 12;
        let doy = (153 * mp + 2) / 5 + day - 1;
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
        let days = era * 146_097 + doe - 719_468;
        Some((((days * 24 + hour) * 60 + minute - offset) * 60 + second) * 1000 + milli)
    })();
    parsed.map_or(f64::NAN, |ms| ms as f64)
}

/// A random version 4 UUID (`crypto.randomUUID`).
pub(crate) fn uuid() -> String {
    let mut b = [0u8; 16];
    if getrandom::fill(&mut b).is_err() {
        // No entropy source: the clock and the address of the buffer still tell ids apart.
        let address = b.as_ptr() as u128;
        let seed = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        b.copy_from_slice(&(seed ^ address).to_le_bytes());
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

pub(crate) fn now_iso() -> String {
    topics_server_core::js::iso_time(topics_server_core::js::now_ms())
}

/// A text column as SQLite hands it over.
pub(crate) fn text_of(value: &SqlValue) -> Option<String> {
    match value {
        SqlValue::Text(s) => Some(s.clone()),
        SqlValue::Blob(b) => Some(String::from_utf8_lossy(b).into_owned()),
        SqlValue::Integer(n) => Some(n.to_string()),
        SqlValue::Real(n) => Some(topics_server_core::js::number(*n)),
        SqlValue::Null => None,
    }
}

#[cfg(test)]
mod tests;
