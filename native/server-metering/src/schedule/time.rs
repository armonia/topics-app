//! Instants as JavaScript keeps them (milliseconds) and the wall clock of a zone.

use chrono::{DateTime, Datelike, FixedOffset, NaiveDate, Offset, TimeZone, Timelike, Utc};
use chrono_tz::Tz;

pub use topics_server_core::js::iso_time;

/// The largest instant a `Date` holds.
pub const MAX_DATE_MS: i64 = 8_640_000_000_000_000;

/// `new Date(ms).toISOString()`, which throws past the range of `Date`.
pub fn iso(ms: i64) -> Result<String, String> {
    if ms.unsigned_abs() > MAX_DATE_MS as u64 {
        return Err("Invalid time value".into());
    }
    Ok(iso_time(ms))
}

/// A zone `Intl.DateTimeFormat` accepts: a name in any case, or `+hh:mm`.
#[derive(Debug, Clone, Copy)]
pub enum Zone {
    Named(Tz),
    Fixed(FixedOffset),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Wall {
    pub year: i32,
    pub month: u32,
    pub day: u32,
    pub hour: u32,
    pub minute: u32,
}

impl Wall {
    pub fn day_text(&self) -> String {
        format!("{:04}-{:02}-{:02}", self.year, self.month, self.day)
    }
}

impl Zone {
    pub fn parse(name: &str) -> Option<Zone> {
        if let Some(offset) = fixed_offset(name) {
            return Some(Zone::Fixed(offset));
        }
        if let Ok(tz) = name.parse::<Tz>() {
            return Some(Zone::Named(tz));
        }
        chrono_tz::TZ_VARIANTS.iter().find(|tz| tz.name().eq_ignore_ascii_case(name)).map(|tz| Zone::Named(*tz))
    }

    /// Seconds the wall clock is ahead of UTC at `ms`.
    fn offset_seconds(&self, at: &DateTime<Utc>) -> i32 {
        match self {
            Zone::Named(tz) => tz.offset_from_utc_datetime(&at.naive_utc()).fix().local_minus_utc(),
            Zone::Fixed(offset) => offset.local_minus_utc(),
        }
    }

    pub fn wall(&self, ms: i64) -> Option<Wall> {
        let at = DateTime::<Utc>::from_timestamp_millis(ms)?;
        let local = at.naive_utc().checked_add_signed(chrono::Duration::seconds(i64::from(self.offset_seconds(&at))))?;
        Some(Wall { year: local.year(), month: local.month(), day: local.day(), hour: local.hour(), minute: local.minute() })
    }

    /// The instant of a wall time, as `Date.parse` picks it for a time without zone.
    pub fn instant(&self, wall_as_utc_ms: i64) -> i64 {
        // Offsets a day around: a repeated wall time takes the first pass, a skipped one moves forward.
        let offset = |ms: i64| DateTime::<Utc>::from_timestamp_millis(ms).map_or(0, |at| i64::from(self.offset_seconds(&at)) * 1000);
        let before = offset(wall_as_utc_ms - 86_400_000);
        let after = offset(wall_as_utc_ms + 86_400_000);
        let first = wall_as_utc_ms - before;
        if offset(first) == before {
            return first;
        }
        let second = wall_as_utc_ms - after;
        if offset(second) == after {
            second
        } else {
            first
        }
    }
}

fn fixed_offset(name: &str) -> Option<FixedOffset> {
    let sign = match name.as_bytes().first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let rest = &name[1..];
    let (h, m) = match rest.len() {
        2 => (rest, "00"),
        4 => (rest.get(..2)?, rest.get(2..)?),
        5 if rest.as_bytes()[2] == b':' => (rest.get(..2)?, rest.get(3..)?),
        _ => return None,
    };
    let number = |s: &str| s.bytes().all(|b| b.is_ascii_digit()).then(|| s.parse::<i32>().ok()).flatten();
    let (h, m) = (number(h)?, number(m)?);
    (h < 24 && m < 60).then_some(())?;
    FixedOffset::east_opt(sign * (h * 3600 + m * 60))
}

/// `Date.UTC(y, m, d, h, min)` for a valid calendar date (`month` from 1).
pub fn date_utc(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> Option<i64> {
    let date = NaiveDate::from_ymd_opt(year, month, day)?.and_hms_opt(hour, minute, 0)?;
    Some(date.and_utc().timestamp_millis())
}

/// `Date.parse` of the ISO 8601 forms: a date alone is UTC, a date and time with
/// no zone is the device's. Other spellings JavaScript guesses at are refused.
pub fn parse_date(text: &str, device_zone: &str) -> Option<i64> {
    static SHAPE: std::sync::OnceLock<Option<regex::Regex>> = std::sync::OnceLock::new();
    let re = SHAPE
        .get_or_init(|| {
            regex::Regex::new(
                r"^([0-9]{4}|[+-][0-9]{6})(?:-([0-9]{2})(?:-([0-9]{2}))?)?(?:[Tt ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?)?(Z|z|[+-][0-9]{2}:?[0-9]{2})?$",
            )
            .ok()
        })
        .as_ref()?;
    let found = re.captures(text)?;
    let number = |i: usize, fallback: u32| found.get(i).map_or(Some(fallback), |m| m.as_str().parse::<u32>().ok());
    let year: i32 = found.get(1)?.as_str().parse().ok()?;
    let (month, day) = (number(2, 1)?, number(3, 1)?);
    let (hour, minute, second) = (number(4, 0)?, number(5, 0)?, number(6, 0)?);
    let milli = found.get(7).map_or(0, |m| {
        let digits: String = m.as_str().chars().chain("000".chars()).take(3).collect();
        digits.parse::<i64>().unwrap_or(0)
    });
    // As JavaScript: 24:00 is the next midnight and the 30th of February rolls over.
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || minute > 59 || second > 59 || hour > 24 || (hour == 24 && (minute, second, milli) != (0, 0, 0)) {
        return None;
    }
    let first = NaiveDate::from_ymd_opt(year, month, 1)?.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis();
    let wall = first + i64::from(day - 1) * 86_400_000 + i64::from(hour) * 3_600_000 + i64::from(minute) * 60_000 + i64::from(second) * 1000 + milli;
    match found.get(8).map(|m| m.as_str()) {
        Some("Z" | "z") => Some(wall),
        Some(offset) => Some(wall - i64::from(fixed_offset(offset)?.local_minus_utc()) * 1000),
        None if found.get(4).is_none() => Some(wall),
        None => Some(Zone::parse(device_zone).map_or(wall, |zone| zone.instant(wall))),
    }
}

/// A random UUID v4.
pub fn uuid() -> String {
    let mut bytes = [0u8; 16];
    if getrandom::fill(&mut bytes).is_err() {
        let seed = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        bytes.copy_from_slice(&seed.to_le_bytes());
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

/// `String.prototype.trim`.
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// `String.prototype.slice(0, units)`: counted in UTF-16 units, never splitting a character.
pub fn js_head(text: &str, units: usize) -> &str {
    let mut used = 0;
    for (at, c) in text.char_indices() {
        used += c.len_utf16();
        if used > units {
            return &text[..at];
        }
    }
    text
}

/// `String.prototype.length`.
pub fn js_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `text.slice(-units)` for an output tail.
pub fn js_tail(text: &str, units: usize) -> &str {
    let mut used = 0;
    for (at, c) in text.char_indices().rev() {
        used += c.len_utf16();
        if used > units {
            return &text[at + c.len_utf8()..];
        }
    }
    text
}
