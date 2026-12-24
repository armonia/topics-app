//! `server/lib/device-time-zone.ts`: the zone every time of day shown to the
//! user is written in, re-read on every call.

use jiff::civil::Date;
use jiff::tz::{Offset, TimeZone, TimeZoneDatabase};
use jiff::Timestamp;

use crate::api::Env;
use crate::services::app_settings::{js_trim, AppSettings};

/// `+01`, `+0100`, `+01:00`: seconds east, and the spelling `Intl` answers.
fn offset_zone(name: &str) -> Option<(i32, String)> {
    let (sign, digits) = match name.strip_prefix('+') {
        Some(rest) => (1, rest),
        None => (-1, name.strip_prefix('-')?),
    };
    let digits = match digits.len() {
        2 | 4 => digits.to_string(),
        5 if digits.as_bytes()[2] == b':' => format!("{}{}", &digits[..2], &digits[3..]),
        _ => return None,
    };
    if !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let hours: i32 = digits[..2].parse().ok()?;
    let minutes: i32 = if digits.len() == 4 { digits[2..].parse().ok()? } else { 0 };
    if hours > 23 || minutes > 59 {
        return None;
    }
    let seconds = sign * (hours * 3600 + minutes * 60);
    let shown = if seconds < 0 { '-' } else { '+' };
    Some((seconds, format!("{shown}{hours:02}:{minutes:02}")))
}

/// The zone a name stands for and its canonical spelling, `None` when `Intl`
/// would refuse it.
fn zone(name: &str) -> Option<(TimeZone, String)> {
    let name = js_trim(name);
    if name.starts_with(['+', '-']) {
        let (seconds, shown) = offset_zone(name)?;
        return Some((TimeZone::fixed(Offset::from_seconds(seconds).ok()?), shown));
    }
    let lower = name.to_ascii_lowercase();
    // Files of the system's zone folder that are not IANA names.
    let not_iana = ["factory", "posixrules", "localtime", "etc/unknown"].contains(&lower.as_str())
        || ["posix/", "right/", "systemv/"].iter().any(|p| lower.starts_with(p));
    if name.is_empty() || !name.is_ascii() || not_iana {
        return None;
    }
    // The bundled database has the old names (`US/Pacific`) some systems drop.
    static DATABASE: std::sync::LazyLock<TimeZoneDatabase> = std::sync::LazyLock::new(TimeZoneDatabase::bundled);
    let found = DATABASE.get(name).ok()?;
    let shown = match found.iana_name() {
        Some(iana) if iana.eq_ignore_ascii_case(name) => iana.to_string(),
        _ => name.to_string(),
    };
    Some((found, shown))
}

pub fn is_valid_time_zone(name: &str) -> bool {
    zone(name).is_some()
}

/// The canonical spelling of a valid zone name.
pub fn normalize_time_zone(name: &str) -> Option<String> {
    zone(name).map(|(_, shown)| shown)
}

/// `$TZ` may carry a leading colon.
fn from_env(env: &Env) -> Option<String> {
    let raw = js_trim(env.get("TZ")?);
    let raw = raw.strip_prefix(':').unwrap_or(raw);
    is_valid_time_zone(raw).then(|| raw.to_string())
}

/// The target of the `/etc/localtime` link.
fn from_system_link() -> Option<String> {
    let target = std::fs::read_link("/etc/localtime").ok()?.to_string_lossy().into_owned();
    let name = &target[target.rfind("zoneinfo/")? + "zoneinfo/".len()..];
    is_valid_time_zone(name).then(|| name.to_string())
}

fn from_runtime() -> Option<String> {
    TimeZone::system().iana_name().filter(|n| is_valid_time_zone(n)).map(str::to_string)
}

/// The device's own zone, ignoring the user's setting.
pub fn system_time_zone(env: &Env) -> String {
    from_env(env).or_else(from_system_link).or_else(from_runtime).unwrap_or_else(|| "UTC".into())
}

/// The user's setting, else the device's zone.
pub fn device_time_zone(settings: &AppSettings, env: &Env) -> String {
    match settings.time_zone.as_deref() {
        Some(chosen) if is_valid_time_zone(chosen) => js_trim(chosen).to_string(),
        _ => system_time_zone(env),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
pub struct ZonedParts {
    pub year: i64,
    pub month: i64,
    pub day: i64,
    pub hour: i64,
    pub minute: i64,
}

/// What `Intl` throws on a bad zone or instant.
fn invalid(what: &str) -> String {
    format!("Invalid {what}")
}

/// The wall clock of an instant in a zone.
pub fn zoned_parts(ms: i64, time_zone: &str) -> Result<ZonedParts, String> {
    let (tz, _) = zone(time_zone).ok_or_else(|| invalid("time zone"))?;
    let at = Timestamp::from_millisecond(ms).map_err(|_| invalid("time value"))?.to_zoned(tz);
    Ok(ZonedParts {
        year: at.year().into(),
        month: at.month().into(),
        day: at.day().into(),
        hour: at.hour().into(),
        minute: at.minute().into(),
    })
}

/// `04:36`.
pub fn clock_hm(ms: i64, time_zone: &str) -> Result<String, String> {
    let p = zoned_parts(ms, time_zone)?;
    Ok(format!("{:02}:{:02}", p.hour, p.minute))
}

/// `2026-11-28`.
pub fn day_of(ms: i64, time_zone: &str) -> Result<String, String> {
    let p = zoned_parts(ms, time_zone)?;
    Ok(format!("{}-{:02}-{:02}", p.year, p.month, p.day))
}

/// `Date.UTC`: a month or a day out of range carries over.
fn date_utc(year: i64, month: i64, day: i64, hour: i64, minute: i64) -> Result<i64, String> {
    let year = if (0..=99).contains(&year) { 1900 + year } else { year };
    let months = year.saturating_mul(12).saturating_add(month - 1);
    let first = i16::try_from(months.div_euclid(12))
        .ok()
        .and_then(|y| Date::new(y, months.rem_euclid(12) as i8 + 1, 1).ok())
        .ok_or_else(|| invalid("time value"))?;
    let days = first.duration_since(Date::constant(1970, 1, 1)).as_hours() / 24;
    Ok(((days + day - 1) * 24 + hour) * 3_600_000 + minute * 60_000)
}

fn offset_ms(ms: i64, time_zone: &str) -> Result<i64, String> {
    let minute = ms.div_euclid(60_000) * 60_000;
    let p = zoned_parts(minute, time_zone)?;
    Ok(date_utc(p.year, p.month, p.day, p.hour, p.minute)? - minute)
}

/// A wall clock reading; `day` may overflow.
#[derive(Clone, Copy, Debug, serde::Deserialize)]
pub struct Wall {
    pub year: i64,
    pub month: i64,
    pub day: i64,
    #[serde(default)]
    pub hour: i64,
    #[serde(default)]
    pub minute: i64,
}

/// The instant at which the zone's clock reads `wall`. A time that happens
/// twice gives the first; one that does not exist is pushed ahead by the gap.
pub fn zoned_wall_to_ms(wall: Wall, time_zone: &str) -> Result<i64, String> {
    let as_utc = date_utc(wall.year, wall.month, wall.day, wall.hour, wall.minute)?;
    const DAY: i64 = 86_400_000;
    let mut candidates = Vec::new();
    for d in [-DAY, 0, DAY] {
        candidates.push(as_utc - offset_ms(as_utc + d, time_zone)?);
    }
    let mut real = Vec::new();
    for &c in &candidates {
        if c + offset_ms(c, time_zone)? == as_utc {
            real.push(c);
        }
    }
    let found = if real.is_empty() { candidates.into_iter().max() } else { real.into_iter().min() };
    found.ok_or_else(|| invalid("time value"))
}

/// The start of the calendar day that holds `ms`, `days_back` days earlier.
pub fn start_of_day_ms(ms: i64, days_back: i64, time_zone: &str) -> Result<i64, String> {
    let p = zoned_parts(ms, time_zone)?;
    zoned_wall_to_ms(Wall { year: p.year, month: p.month, day: p.day - days_back, hour: 0, minute: 0 }, time_zone)
}

/// The first instant after `after` at which the clock reads `minutes_of_day`.
pub fn next_wall_clock_after(after: i64, minutes_of_day: i64, time_zone: &str) -> Result<i64, String> {
    let p = zoned_parts(after, time_zone)?;
    let at = |offset: i64| {
        let wall = Wall {
            year: p.year,
            month: p.month,
            day: p.day + offset,
            hour: minutes_of_day.div_euclid(60),
            minute: minutes_of_day % 60,
        };
        zoned_wall_to_ms(wall, time_zone)
    };
    let today = at(0)?;
    if today > after {
        Ok(today)
    } else {
        at(1)
    }
}
