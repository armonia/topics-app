//! `Date.parse` for the shapes the probes meet: ISO 8601 (also with a space),
//! RFC 2822 and the default output of `date`. Anything else is not a date.
//! (JavaScript engines accept more legacy forms than these.)

use crate::ports::machine::Calendar;

/// Days since 1970-01-01 of a civil date (Howard Hinnant's algorithm).
fn days(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn month_length(year: i64, month: i64) -> i64 {
    days(if month == 12 { year + 1 } else { year }, month % 12 + 1, 1) - days(year, month, 1)
}

fn utc_ms(y: i64, mo: i64, d: i64, h: i64, mi: i64, s: i64, ms: i64) -> Option<i64> {
    let hour_ok = h < 24 || (h == 24 && mi == 0 && s == 0 && ms == 0);
    if !(1..=12).contains(&mo) || d < 1 || d > month_length(y, mo) || !hour_ok || mi > 59 || s > 59 {
        return None;
    }
    Some(days(y, mo, d) * 86_400_000 + h * 3_600_000 + mi * 60_000 + s * 1000 + ms)
}

fn offset_ms(zone: &str) -> Option<i64> {
    if matches!(zone, "Z" | "z" | "GMT" | "UTC" | "UT") {
        return Some(0);
    }
    let sign = match zone.chars().next()? {
        '+' => 1,
        '-' => -1,
        _ => return None,
    };
    let digits: String = zone[1..].chars().filter(|c| *c != ':').collect();
    if digits.len() != 4 {
        return None;
    }
    let n: i64 = digits.parse().ok()?;
    Some(sign * (n / 100 * 60 + n % 100) * 60_000)
}

fn int(text: Option<regex::Match<'_>>) -> i64 {
    text.and_then(|m| m.as_str().parse().ok()).unwrap_or(0)
}

fn month_of(name: &str) -> Option<i64> {
    ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].iter().position(|m| name.eq_ignore_ascii_case(m)).map(|i| i as i64 + 1)
}

/// `None` is `NaN`.
pub fn parse(text: &str, calendar: &dyn Calendar) -> Option<i64> {
    let text = text.trim();
    let local = |ms: i64| ms - calendar.utc_offset_ms(ms);
    let iso = super::re!(r"^([0-9]{4})-([0-9]{2})(?:-([0-9]{2}))?(?:([T ])([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?)?\s*(Z|z|[+-][0-9]{2}:?[0-9]{2})?$");
    if let Some(c) = iso.captures(text) {
        let has_time = c.get(5).is_some();
        let day = if c.get(3).is_some() { int(c.get(3)) } else { 1 };
        let fraction = c.get(8).map(|m| format!("{:0<3}", m.as_str())).and_then(|f| f.get(..3).and_then(|f| f.parse().ok())).unwrap_or(0);
        let wall = utc_ms(int(c.get(1)), int(c.get(2)), day, int(c.get(5)), int(c.get(6)), int(c.get(7)), fraction)?;
        return match c.get(9) {
            Some(zone) => Some(wall - offset_ms(zone.as_str())?),
            // A date alone is UTC, a date and time without a zone is local.
            None if has_time => Some(local(wall)),
            None => Some(wall),
        };
    }
    let rfc = super::re!(r"^(?:[A-Za-z]{3},?\s+)?([0-9]{1,2})\s+([A-Za-z]{3})\s+([0-9]{4})\s+([0-9]{2}):([0-9]{2})(?::([0-9]{2}))?(?:\s+(\S+))?$");
    if let Some(c) = rfc.captures(text) {
        let wall = utc_ms(int(c.get(3)), month_of(&c[2])?, int(c.get(1)), int(c.get(4)), int(c.get(5)), int(c.get(6)), 0)?;
        return match c.get(7) {
            Some(zone) => Some(wall - offset_ms(zone.as_str())?),
            None => Some(local(wall)),
        };
    }
    let unix = super::re!(r"^[A-Za-z]{3}\s+([A-Za-z]{3})\s+([0-9]{1,2})\s+([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\s+(\S+))?\s+([0-9]{4})$");
    let c = unix.captures(text)?;
    let wall = utc_ms(int(c.get(7)), month_of(&c[1])?, int(c.get(2)), int(c.get(3)), int(c.get(4)), int(c.get(5)), 0)?;
    match c.get(6) {
        Some(zone) => Some(wall - offset_ms(zone.as_str())?),
        None => Some(local(wall)),
    }
}
