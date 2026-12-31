//! `Date`: the calendar, `toISOString` and the ISO forms of `Date.parse`.

use std::time::{SystemTime, UNIX_EPOCH};

/// The range of `Date`, both ways from 1970.
pub const MAX_DATE_MS: i64 = 8_640_000_000_000_000;

/// `Date.now()`.
pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Days since 1970-01-01 of a civil date, `month` from 1 to 12 (Howard Hinnant's
/// algorithm). A day past the end of its month rolls over, as in `Date.UTC`.
pub fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// The year, month (from 1) and day of a count of days since 1970-01-01.
pub fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(month <= 2), month, day)
}

/// `new Date(ms).toISOString()`.
pub fn iso_time(ms: i64) -> String {
    let (year, month, day) = civil_from_days(ms.div_euclid(86_400_000));
    let rest = ms.rem_euclid(86_400_000);
    let year = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else {
        format!("{}{:06}", if year < 0 { '-' } else { '+' }, year.unsigned_abs())
    };
    let (h, m, s, milli) = (rest / 3_600_000, rest / 60_000 % 60, rest / 1000 % 60, rest % 1000);
    format!("{year}-{month:02}-{day:02}T{h:02}:{m:02}:{s:02}.{milli:03}Z")
}

/// [`iso_time`]; `None` where JavaScript throws `RangeError`.
pub fn iso_checked(ms: i64) -> Option<String> {
    (ms.unsigned_abs() <= MAX_DATE_MS as u64).then(|| iso_time(ms))
}

/// An ISO 8601 text read but not yet placed in time: what a text without a zone
/// means is the caller's choice.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct IsoDate {
    pub year: i64,
    pub month: i64,
    pub day: i64,
    /// Milliseconds since midnight; `24:00` is a whole day.
    pub time_ms: i64,
    pub has_time: bool,
    /// `false` for `YYYY` and `YYYY-MM`.
    pub has_day: bool,
    /// Minutes east of UTC; `None` when no zone is written.
    pub offset_min: Option<i64>,
}

impl IsoDate {
    /// The written wall clock, counted as if it were UTC.
    pub fn wall_ms(&self) -> i64 {
        days_from_civil(self.year, self.month, self.day) * 86_400_000 + self.time_ms
    }

    /// Whether the month has that day: `Date.parse` takes any day up to 31.
    pub fn is_real_day(&self) -> bool {
        civil_from_days(days_from_civil(self.year, self.month, self.day)) == (self.year, self.month, self.day)
    }

    /// Epoch milliseconds. A time with no zone is shifted by `local`, which gets
    /// the wall clock and answers the instant; a date alone is UTC.
    pub fn instant_or(&self, local: impl FnOnce(i64) -> Option<i64>) -> Option<i64> {
        match self.offset_min {
            Some(offset) => Some(self.wall_ms() - offset * 60_000),
            None if self.has_time => local(self.wall_ms()),
            None => Some(self.wall_ms()),
        }
    }

    /// Epoch milliseconds with a time that has no zone read as UTC.
    pub fn utc_ms(&self) -> i64 {
        self.wall_ms() - self.offset_min.unwrap_or(0) * 60_000
    }
}

/// The ISO forms of `Date.parse`: `YYYY[-MM[-DD]]` (or `±YYYYYY`), then `T`, `t`
/// or a space, `HH:MM[:SS[.f]]`, and `Z`, `z` or `±HH[:]MM`. `NaN` for Bun, so
/// refused: an offset of hours alone or after no time, the year `-000000`, an
/// instant outside the range of `Date`.
pub fn parse_iso(text: &str) -> Option<IsoDate> {
    let mut at = Cursor(text.as_bytes());
    let year = match at.one_of(b"+-") {
        Some(b'-') => -at.number(6).filter(|&year| year != 0)?,
        Some(_) => at.number(6)?,
        None => at.number(4)?,
    };
    let (mut month, mut day, mut has_day) = (1, 1, false);
    if at.one_of(b"-").is_some() {
        month = at.number(2)?;
        if at.one_of(b"-").is_some() {
            day = at.number(2)?;
            has_day = true;
        }
    }
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let has_time = at.one_of(b"Tt ").is_some();
    let mut time_ms = 0;
    if has_time {
        let hour = at.number(2)?;
        at.one_of(b":")?;
        let minute = at.number(2)?;
        let (mut second, mut milli) = (0, 0);
        if at.one_of(b":").is_some() {
            second = at.number(2)?;
            if at.one_of(b".").is_some() {
                let digits = at.0.iter().take_while(|c| c.is_ascii_digit()).count();
                if digits == 0 {
                    return None;
                }
                for i in 0..3 {
                    milli = milli * 10 + if i < digits { i64::from(at.0[i] - b'0') } else { 0 };
                }
                at.0 = &at.0[digits..];
            }
        }
        if hour > 24 || minute > 59 || second > 59 || (hour == 24 && (minute, second, milli) != (0, 0, 0)) {
            return None;
        }
        time_ms = ((hour * 60 + minute) * 60 + second) * 1000 + milli;
    }
    let offset_min = match at.one_of(b"Zz+-") {
        None => None,
        Some(b'Z' | b'z') => Some(0),
        Some(sign) => {
            if !has_time {
                return None;
            }
            let hours = at.number(2)?;
            at.one_of(b":");
            let minutes = at.number(2)?;
            if hours > 23 || minutes > 59 {
                return None;
            }
            Some((hours * 60 + minutes) * if sign == b'-' { -1 } else { 1 })
        }
    };
    let date = IsoDate { year, month, day, time_ms, has_time, has_day, offset_min };
    (at.0.is_empty() && date.utc_ms().unsigned_abs() <= MAX_DATE_MS as u64).then_some(date)
}

/// [`parse_iso`] of a text that names the day.
pub fn parse_iso_day(text: &str) -> Option<IsoDate> {
    parse_iso(text).filter(|date| date.has_day)
}

/// Milliseconds east of UTC of the zone of this machine at an instant.
#[cfg(feature = "local-time")]
pub fn local_offset_ms(utc_ms: i64) -> Option<i64> {
    let at = jiff::Timestamp::from_millisecond(utc_ms).ok()?;
    Some(i64::from(jiff::tz::TimeZone::system().to_offset(at).seconds()) * 1000)
}

/// The instant of a wall clock of this machine, as `new Date(y, m, d, …)` reads
/// it: an hour that happens twice is the first one, an hour that does not exist
/// is read with the offset before the jump.
#[cfg(feature = "local-time")]
pub fn local_instant(wall_ms: i64) -> Option<i64> {
    let zone = jiff::tz::TimeZone::system();
    let wall = jiff::tz::Offset::UTC.to_datetime(jiff::Timestamp::from_millisecond(wall_ms).ok()?);
    zone.to_ambiguous_timestamp(wall).compatible().ok().map(|at| at.as_millisecond())
}

struct Cursor<'a>(&'a [u8]);

impl Cursor<'_> {
    /// Exactly `width` digits.
    fn number(&mut self, width: usize) -> Option<i64> {
        let part = self.0.get(..width)?;
        let value = part.iter().try_fold(0, |n, c| c.is_ascii_digit().then(|| n * 10 + i64::from(c - b'0')))?;
        self.0 = &self.0[width..];
        Some(value)
    }

    /// The next byte, taken when it is one of `wanted`.
    fn one_of(&mut self, wanted: &[u8]) -> Option<u8> {
        let first = *self.0.first().filter(|c| wanted.contains(c))?;
        self.0 = &self.0[1..];
        Some(first)
    }
}
