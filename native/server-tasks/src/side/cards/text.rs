//! JavaScript string and date behaviour these modules depend on.

/// What `\s` matches in a JavaScript regex, and what `trim` removes.
pub fn is_js_space(c: char) -> bool {
    matches!(c, '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

pub fn trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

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
    let bytes = s.as_bytes();
    let num = |from: usize, to: usize| -> Option<i64> {
        let part = s.get(from..to)?;
        part.bytes().all(|b| b.is_ascii_digit()).then(|| part.parse().ok()).flatten()
    };
    let at = |i: usize, c: u8| bytes.get(i) == Some(&c);
    let (year, month, day) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    if !at(4, b'-') || !at(7, b'-') || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let mut ms = (era * 146_097 + doe - 719_468) * 86_400_000;
    if bytes.len() == 10 {
        return Some(ms);
    }
    if !(at(10, b'T') || at(10, b' ')) || !at(13, b':') {
        return None;
    }
    let (hour, minute) = (num(11, 13)?, num(14, 16)?);
    let mut i = 16;
    let mut second = 0;
    let mut milli = 0;
    if at(i, b':') {
        second = num(17, 19)?;
        i = 19;
        if at(i, b'.') {
            let digits: String = s[i + 1..].chars().take_while(char::is_ascii_digit).collect();
            if digits.is_empty() {
                return None;
            }
            milli = format!("{digits:0<3}")[..3].parse().ok()?;
            i += 1 + digits.len();
        }
    }
    if hour > 24 || minute > 59 || second > 59 {
        return None;
    }
    ms += hour * 3_600_000 + minute * 60_000 + second * 1000 + milli;
    match bytes.get(i) {
        None => Some(ms),
        Some(b'Z') if i + 1 == bytes.len() => Some(ms),
        Some(sign @ (b'+' | b'-')) if i + 6 == bytes.len() && at(i + 3, b':') => {
            let offset = num(i + 1, i + 3)? * 3_600_000 + num(i + 4, i + 6)? * 60_000;
            Some(if *sign == b'+' { ms - offset } else { ms + offset })
        }
        _ => None,
    }
}

/// `Math.round`.
pub fn round(x: f64) -> f64 {
    (x + 0.5).floor()
}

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
