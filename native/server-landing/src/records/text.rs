//! Text and dates measured as JavaScript measures them.

/// `\s` of a JavaScript regular expression, as the inside of a class.
pub use topics_server_js::SPACE as JS_SPACE;

pub use topics_server_js::is_space as is_js_space;

pub use topics_server_js::js_trim;

/// `text.trim().split(/\s+/)` without the empty parts.
pub fn js_words(text: &str) -> impl Iterator<Item = &str> {
    text.split(is_js_space).filter(|word| !word.is_empty())
}

pub use topics_server_js::utf16_len;

pub use topics_server_js::utf16_head_lossy as utf16_prefix;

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
    let date = topics_server_js::parse_iso_day(text).filter(|date| date.is_real_day())?;
    date.instant_or(|_| None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_are_read_as_javascript_reads_them() {
        for ms in [0, 1_767_323_045_007, 951_782_400_000, 1_797_000_000_123] {
            assert_eq!(parse_date(&topics_server_core::js::iso_time(ms)), Some(ms));
        }
        assert_eq!(parse_date("2026-12-10T10:00:00Z"), parse_date("2026-12-10T12:00:00+02:00"));
        assert_eq!(parse_date("2026-12-10"), parse_date("2026-12-10T00:00Z"));
        for wrong in ["", "x", "2026-13-01", "2026-02-30", "2026-12-10T10:00:00", "2026-12-10T25:00Z", "é026-12-10", "2026-12-10T10:00:00.Z"] {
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
