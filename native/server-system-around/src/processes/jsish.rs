//! The few JavaScript behaviours the translated modules depend on.

use chrono::{Duration, NaiveDate};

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

pub use topics_server_js::is_space as is_js_space;

pub use topics_server_js::js_trim as trim;

pub use topics_server_js::trim_end;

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

pub use topics_server_js::to_fixed;

pub use topics_server_js::round;

/// `new Date(year, month0, day, h, m, s).getTime()`: local time, overflowing fields roll over.
pub fn local_time_ms(year: i32, month0: u32, day: i64, h: i64, m: i64, s: i64) -> Option<i64> {
    let year = if (0..=99).contains(&year) { year + 1900 } else { year };
    let first = NaiveDate::from_ymd_opt(year, month0 + 1, 1)?.and_hms_opt(0, 0, 0)?;
    let naive = first.checked_add_signed(Duration::days(day - 1) + Duration::hours(h) + Duration::minutes(m) + Duration::seconds(s))?;
    topics_server_js::local_instant(naive.and_utc().timestamp_millis())
}

/// `Date.parse` for the shapes the server writes: ISO 8601 with a zone, without
/// one (local time), a bare date (UTC). Anything else is `None` (`NaN`).
pub fn parse_date(text: &str) -> Option<i64> {
    topics_server_js::parse_iso_day(text)?.instant_or(topics_server_js::local_instant)
}
