//! JavaScript string and date behaviour these modules depend on.

pub use topics_server_js::is_space as is_js_space;

pub use topics_server_js::js_trim as trim;

/// `s.replace(/\s+/g, " ")`.
pub fn collapse(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut space = false;
    for c in s.chars() {
        if is_js_space(c) {
            if !space {
                out.push(' ');
            }
            space = true;
        } else {
            out.push(c);
            space = false;
        }
    }
    out
}

/// `s.length`.
pub fn len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `s.slice(0, n)`; a split surrogate pair becomes U+FFFD, as on encoding.
pub fn head(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

/// `s.length > n ? s.slice(0, n - 1) + "…" : s`.
pub fn clip(s: &str, n: usize) -> String {
    if len(s) > n {
        format!("{}…", head(s, n - 1))
    } else {
        s.to_string()
    }
}

/// `Date.parse` for the ISO forms the database holds; `None` is `NaN`. A time
/// with no zone is read as UTC.
pub fn date_ms(s: &str) -> Option<i64> {
    topics_server_js::parse_iso_day(s).map(|date| date.utc_ms())
}

/// `Math.round`.
pub use topics_server_js::round;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_read_back_what_iso_time_writes() {
        for ms in [0, 1_767_323_045_007, 951_782_400_000, -1] {
            assert_eq!(date_ms(&topics_server_core::js::iso_time(ms)), Some(ms));
        }
        assert_eq!(date_ms("not a date"), None);
        assert_eq!(date_ms("2026-01-02T03:04:05+02:00"), date_ms("2026-01-02T01:04:05Z"));
        assert_eq!(date_ms("2026-01-02é"), None);
    }
}
