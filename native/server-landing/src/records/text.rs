//! Text and dates measured as JavaScript measures them.

/// `\s` of a JavaScript regular expression, as the inside of a class.
pub const JS_SPACE: &str = r"\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";

pub fn is_js_space(c: char) -> bool {
    c == '\u{FEFF}' || (c.is_whitespace() && c != '\u{85}')
}

/// `text.trim()`.
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// `text.trim().split(/\s+/)` without the empty parts.
pub fn js_words(text: &str) -> impl Iterator<Item = &str> {
    text.split(is_js_space).filter(|word| !word.is_empty())
}

/// `text.length`.
pub fn utf16_len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// `text.slice(0, units)`. Half of a pair is written as U+FFFD, what the lone
/// surrogate becomes in the database and on disk.
pub fn utf16_prefix(text: &str, units: usize) -> String {
    let mut out = String::new();
    let mut left = units;
    for c in text.chars() {
        if left == 0 {
            break;
        }
        if c.len_utf16() > left {
            out.push('\u{FFFD}');
            break;
        }
        left -= c.len_utf16();
        out.push(c);
    }
    out
}

/// `text.replace(/\s+/g, " ")`.
pub fn one_line(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_space = false;
    for c in text.chars() {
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

/// `Date.parse` of an ISO date: a day, or a day and a time with `Z` or an
/// offset. Any other form (one without a zone is local time in JavaScript) is `None`.
pub fn parse_date(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    let number = |from: usize, to: usize| -> Option<i64> {
        let part = bytes.get(from..to)?;
        part.iter().try_fold(0i64, |n, b| {
            b.is_ascii_digit().then(|| n * 10 + i64::from(b - b'0'))
        })
    };
    let mark = |at: usize, wanted: u8| bytes.get(at) == Some(&wanted);
    let (year, month, day) = (number(0, 4)?, number(5, 7)?, number(8, 10)?);
    if !mark(4, b'-') || !mark(7, b'-') || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    // Days since 1970-01-01 (Howard Hinnant's algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    if topics_server_core::js::iso_time(days * 86_400_000).get(..10) != text.get(..10) {
        return None; // the 31st of a shorter month
    }
    if bytes.len() == 10 {
        return Some(days * 86_400_000);
    }
    let (hour, minute) = (number(11, 13)?, number(14, 16)?);
    if !mark(10, b'T') || !mark(13, b':') || hour > 23 || minute > 59 {
        return None;
    }
    let (mut at, mut ms) = (16, 0);
    if mark(at, b':') {
        let second = number(17, 19)?;
        if second > 59 {
            return None;
        }
        ms = second * 1000;
        at = 19;
        if mark(at, b'.') {
            let digits = bytes
                .get(20..)?
                .iter()
                .take_while(|b| b.is_ascii_digit())
                .count();
            if digits == 0 {
                return None;
            }
            let kept = digits.min(3);
            ms += number(20, 20 + kept)? * [100, 10, 1].get(kept - 1).copied().unwrap_or(1);
            at = 20 + digits;
        }
    }
    let offset = match bytes.get(at)? {
        b'Z' if bytes.len() == at + 1 => 0,
        sign @ (b'+' | b'-') if bytes.len() == at + 6 && mark(at + 3, b':') => {
            let minutes = number(at + 1, at + 3)? * 60 + number(at + 4, at + 6)?;
            if *sign == b'-' {
                -minutes
            } else {
                minutes
            }
        }
        _ => return None,
    };
    Some(days * 86_400_000 + (hour * 60 + minute - offset) * 60_000 + ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_are_read_as_javascript_reads_them() {
        for ms in [0, 1_767_323_045_007, 951_782_400_000, 1_797_000_000_123] {
            assert_eq!(parse_date(&topics_server_core::js::iso_time(ms)), Some(ms));
        }
        assert_eq!(
            parse_date("2026-12-10T10:00:00Z"),
            parse_date("2026-12-10T12:00:00+02:00")
        );
        assert_eq!(parse_date("2026-12-10"), parse_date("2026-12-10T00:00Z"));
        for wrong in [
            "",
            "x",
            "2026-13-01",
            "2026-02-30",
            "2026-12-10T10:00:00",
            "2026-12-10T25:00Z",
            "é026-12-10",
            "2026-12-10T10:00:00.Z",
        ] {
            assert_eq!(parse_date(wrong), None, "{wrong}");
        }
    }

    #[test]
    fn lengths_count_utf16_units() {
        assert_eq!(utf16_len("a😀"), 3);
        assert_eq!(utf16_prefix("a😀b", 2), "a\u{FFFD}");
        assert_eq!(utf16_prefix("a😀b", 3), "a😀");
        assert_eq!(js_trim("\u{FEFF} x\u{A0}"), "x");
        assert_eq!(one_line("a \n\t b"), "a b");
    }
}
