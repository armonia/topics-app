//! The few string and date behaviours of JavaScript this area depends on.

/// `\s` and what `String.prototype.trim` removes.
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

/// `s.length`: UTF-16 units.
pub fn len(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// `s.slice(0, max)`. A surrogate pair cut in half is dropped whole.
pub fn cut(s: &str, max: usize) -> &str {
    let mut units = 0;
    for (at, c) in s.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &s[..at];
        }
    }
    s
}

/// Days since 1970-01-01 of a civil date (Howard Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn digits(s: &str, n: usize) -> Option<(i64, &str)> {
    let head = s.get(..n)?;
    if !head.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some((head.parse().ok()?, &s[n..]))
}

/// `Date.parse` for the ISO 8601 forms. A date and time with no offset is read
/// as UTC: `local_offset_min` shifts it when the server is not on UTC. `None`
/// is `NaN`. A form that is not ISO (a mail header, what a person typed) is read
/// as the inbox reads it.
pub fn date_parse(text: &str, local_offset_min: i64) -> Option<i64> {
    iso_parse(text, local_offset_min).or_else(|| crate::inbox::js::date_parse(text))
}

fn iso_parse(text: &str, local_offset_min: i64) -> Option<i64> {
    let (year, mut rest) = digits(text, 4)?;
    let (mut month, mut day) = (1, 1);
    if let Some(r) = rest.strip_prefix('-') {
        (month, rest) = digits(r, 2)?;
        if let Some(r) = rest.strip_prefix('-') {
            (day, rest) = digits(r, 2)?;
        }
    }
    // V8 takes any day up to 31 and rolls it over into the next month.
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let base = days_from_civil(year, month, day) * 86_400_000;
    if rest.is_empty() {
        return Some(base);
    }
    let rest = rest.strip_prefix(['T', 't', ' '])?;
    let (hour, rest) = digits(rest, 2)?;
    let (minute, mut rest) = digits(rest.strip_prefix(':')?, 2)?;
    let (mut second, mut milli) = (0, 0);
    if let Some(r) = rest.strip_prefix(':') {
        (second, rest) = digits(r, 2)?;
        if let Some(r) = rest.strip_prefix('.') {
            let n = r.bytes().take_while(u8::is_ascii_digit).count();
            if n == 0 {
                return None;
            }
            let padded = format!("{:0<3}", &r[..n.min(3)]);
            milli = padded.parse().ok()?;
            rest = &r[n..];
        }
    }
    if hour > 24 || minute > 59 || second > 59 || (hour == 24 && (minute | second | milli) != 0) {
        return None;
    }
    let offset_min = match rest {
        "" => local_offset_min,
        "Z" | "z" => 0,
        _ => {
            let sign = match rest.as_bytes().first()? {
                b'+' => 1,
                b'-' => -1,
                _ => return None,
            };
            let (h, r) = digits(&rest[1..], 2)?;
            let (m, r) = digits(r.strip_prefix(':').unwrap_or(r), 2)?;
            if !r.is_empty() || h > 23 || m > 59 {
                return None;
            }
            sign * (h * 60 + m)
        }
    };
    Some(base + hour * 3_600_000 + minute * 60_000 + second * 1000 + milli - offset_min * 60_000)
}

pub use topics_server_core::js::iso_time;
