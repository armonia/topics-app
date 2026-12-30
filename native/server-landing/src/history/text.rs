//! Strings as JavaScript cuts and trims them.

use topics_server_js::is_space as is_js_space;

pub use topics_server_js::js_trim as trim;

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
    out.split('\0').filter(|name| !name.is_empty()).map(str::to_owned).collect()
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
    let date = topics_server_js::parse_iso_day(s).filter(|date| date.is_real_day())?;
    date.instant_or(|_| None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_are_read_as_date_parse_reads_them() {
        assert_eq!(parse_date("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(parse_date("2026-01-02T03:04:05.007Z"), Some(1_767_323_045_007));
        assert_eq!(parse_date("2026-01-02T05:04:05.007+02:00"), Some(1_767_323_045_007));
        assert_eq!(parse_date("2000-02-29"), Some(951_782_400_000));
        for bad in ["", "yesterday", "2026-02-30T00:00:00Z", "2026-01-02T03:04:05", "2026-01-02T25:00:00Z", "2026-01-02Tx"] {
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
