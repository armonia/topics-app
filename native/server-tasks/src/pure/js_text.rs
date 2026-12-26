//! String and date behaviour as JavaScript has it, where Rust differs.

use std::sync::LazyLock;

use regex::Regex;

/// What `\s` and `String.prototype.trim` call white space, as a regex class body.
pub const SPACE: &str = r"\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

/// Compiles a pattern written in this crate. `{S}` stands for [`SPACE`].
pub(crate) fn pattern(source: &str) -> Regex {
    Regex::new(&source.replace("{S}", SPACE)).expect("a pattern of this crate")
}

pub fn is_space(c: char) -> bool {
    matches!(c, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `s.replace(/\s+/g, ' ')`.
pub fn collapse_spaces(s: &str) -> String {
    static RUN: LazyLock<Regex> = LazyLock::new(|| pattern("[{S}]+"));
    RUN.replace_all(s, " ").into_owned()
}

/// `s.length`: UTF-16 units.
pub fn len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `s.slice(0, n)`. A cut inside a surrogate pair leaves U+FFFD where Bun
/// leaves half a pair.
pub fn head(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

pub(crate) fn days_in_month(year: i64, month: i64) -> i64 {
    days_from_civil(if month == 12 { year + 1 } else { year }, month % 12 + 1, 1) - days_from_civil(year, month, 1)
}

/// `Date.UTC(year, month, day)` for a valid civil date.
pub(crate) fn utc_ms(year: i64, month: i64, day: i64) -> i64 {
    days_from_civil(year, month, day) * 86_400_000
}

/// `Date.parse` for the ISO 8601 forms, `None` for `NaN`. A time without a zone
/// is read as UTC; the free formats of the JavaScript parser are not read.
pub fn date_parse(s: &str) -> Option<i64> {
    static ISO: LazyLock<Regex> = LazyLock::new(|| {
        pattern(r"^([0-9]{4})(?:-([0-9]{2})(?:-([0-9]{2}))?)?(?:[T ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?(Z|[+-][0-9]{2}:?[0-9]{2})?)?$")
    });
    let m = ISO.captures(s)?;
    let number = |i: usize, or: i64| m.get(i).map_or(Some(or), |g| g.as_str().parse::<i64>().ok());
    let (year, month, day) = (number(1, 0)?, number(2, 1)?, number(3, 1)?);
    let (hour, minute, second) = (number(4, 0)?, number(5, 0)?, number(6, 0)?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || minute > 59 || second > 59 || hour > 24 || (hour == 24 && (minute | second) != 0) {
        return None;
    }
    let milli = m.get(7).map_or(0, |g| format!("{:0<3}", g.as_str())[..3].parse().unwrap_or(0));
    let zone = match m.get(8).map(|g| g.as_str()) {
        None | Some("Z") => 0,
        Some(z) => {
            let digits: String = z[1..].chars().filter(|c| *c != ':').collect();
            let (h, min): (i64, i64) = (digits[..2].parse().ok()?, digits[2..].parse().ok()?);
            let offset = (h * 60 + min) * 60_000;
            if z.starts_with('-') { -offset } else { offset }
        }
    };
    Some(utc_ms(year, month, day) + hour * 3_600_000 + minute * 60_000 + second * 1000 + milli - zone)
}
