//! Strings as JavaScript cuts and trims them.

/// What `trim()` and `\s` take for white space.
fn is_js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

pub fn trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// `length`, in UTF-16 units.
pub fn length(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// `slice(0, n)`; a pair cut in half is dropped.
pub fn head(s: &str, n: usize) -> &str {
    let mut units = 0;
    for (at, c) in s.char_indices() {
        units += c.len_utf16();
        if units > n {
            return &s[..at];
        }
    }
    s
}

/// `slice(-n)`.
pub fn tail(s: &str, n: usize) -> &str {
    let mut units = 0;
    for (at, c) in s.char_indices().rev() {
        units += c.len_utf16();
        if units > n {
            return &s[at + c.len_utf8()..];
        }
    }
    s
}

/// Lines trimmed, the empty ones left out.
pub fn lines(out: &str) -> impl Iterator<Item = &str> {
    out.split('\n').map(trim).filter(|line| !line.is_empty())
}

pub fn words(s: &str) -> impl Iterator<Item = &str> {
    s.split(is_js_space).filter(|word| !word.is_empty())
}

/// NUL-separated names, as `-z` prints them.
pub fn names(out: &str) -> Vec<String> {
    out.split('\0')
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .collect()
}

pub fn is_hex(s: &str, lengths: std::ops::RangeInclusive<usize>) -> bool {
    lengths.contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// A full lower-case object id.
pub fn is_full_sha(s: &str) -> bool {
    is_hex(s, 40..=64) && !s.bytes().any(|b| b.is_ascii_uppercase())
}

/// The value when it is not empty (a JavaScript truthy string).
pub fn filled(value: Option<&str>) -> Option<&str> {
    value.filter(|s| !s.is_empty())
}

/// `Date.parse` of an ISO time with its zone, or of a day. A time with no zone
/// is local time in JavaScript: no writer of these columns leaves the zone out,
/// so here it is "no date".
pub fn parse_date(s: &str) -> Option<i64> {
    fn number(s: Option<&str>) -> Option<i64> {
        let s = s?;
        (!s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
            .then(|| s.parse().ok())
            .flatten()
    }
    if !s.is_ascii() {
        return None;
    }
    let (year, month, day) = (
        number(s.get(..4))?,
        number(s.get(5..7))?,
        number(s.get(8..10))?,
    );
    if s.get(4..5) != Some("-") || s.get(7..8) != Some("-") {
        return None;
    }
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let last = match month {
        2 => 28 + i64::from(leap),
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => return None,
    };
    if !(1..=last).contains(&day) {
        return None;
    }
    // Days since 1970-01-01 (Howard Hinnant's algorithm).
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    let rest = &s[10..];
    if rest.is_empty() {
        return Some(days * 86_400_000);
    }
    if !rest.starts_with(['T', 't', ' ']) || rest.get(3..4) != Some(":") {
        return None;
    }
    let (hour, minute) = (number(rest.get(1..3))?, number(rest.get(4..6))?);
    let mut rest = rest.get(6..)?;
    let (mut second, mut milli) = (0, 0);
    if let Some(after) = rest.strip_prefix(':') {
        second = number(after.get(..2))?;
        rest = after.get(2..)?;
        if let Some(fraction) = rest.strip_prefix('.') {
            let digits = fraction.bytes().take_while(u8::is_ascii_digit).count();
            if digits == 0 {
                return None;
            }
            milli = format!("{:0<3}", &fraction[..digits.min(3)]).parse().ok()?;
            rest = &fraction[digits..];
        }
    }
    let whole_day_end = hour == 24 && minute == 0 && second == 0 && milli == 0;
    if (hour > 23 && !whole_day_end) || minute > 59 || second > 59 {
        return None;
    }
    let offset = match rest.as_bytes().first()? {
        b'Z' | b'z' if rest.len() == 1 => 0,
        sign @ (b'+' | b'-') => {
            let zone: String = rest[1..].chars().filter(|c| *c != ':').collect();
            let (h, m) = (number(zone.get(..2))?, number(zone.get(2..))?);
            if zone.len() != 4 || h > 23 || m > 59 {
                return None;
            }
            (h * 60 + m) * if *sign == b'-' { -1 } else { 1 }
        }
        _ => return None,
    };
    Some(days * 86_400_000 + (hour * 60 + minute - offset) * 60_000 + second * 1000 + milli)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_are_read_as_date_parse_reads_them() {
        assert_eq!(parse_date("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(
            parse_date("2026-01-02T03:04:05.007Z"),
            Some(1_767_323_045_007)
        );
        assert_eq!(
            parse_date("2026-01-02T05:04:05.007+02:00"),
            Some(1_767_323_045_007)
        );
        assert_eq!(parse_date("2000-02-29"), Some(951_782_400_000));
        for bad in [
            "",
            "yesterday",
            "2026-02-30T00:00:00Z",
            "2026-01-02T03:04:05",
            "2026-01-02T25:00:00Z",
            "2026-01-02Tx",
        ] {
            assert_eq!(parse_date(bad), None, "{bad}");
        }
    }

    #[test]
    fn cuts_count_utf16_units() {
        assert_eq!((head("abc", 2), tail("abc", 2)), ("ab", "bc"));
        assert_eq!((head("è€x", 2), tail("è€x", 2)), ("è€", "€x"));
        assert_eq!(length("a\u{1f600}"), 3);
        assert_eq!(trim("\u{feff} x\u{a0}"), "x");
    }
}
