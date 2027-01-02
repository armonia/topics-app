//! `server/lib/device-time-zone.ts`: the user's day, in their zone.

use jiff::civil::date;
use jiff::tz::TimeZone;
use jiff::{Timestamp, ToSpan};
use rusqlite::Connection;

use crate::Env;

fn named(name: &str) -> Option<TimeZone> {
    TimeZone::get(name.trim()).ok().filter(|_| !name.trim().is_empty())
}

/// The setting, else `$TZ`, else the system's zone, else UTC.
pub fn device_zone(db: Option<&Connection>, env: &Env) -> TimeZone {
    let setting = db.and_then(|db| {
        db.query_row("SELECT time_zone FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<String>>(0)).ok().flatten()
    });
    setting
        .as_deref()
        .and_then(named)
        .or_else(|| env.get("TZ").and_then(|tz| named(tz.trim().trim_start_matches(':'))))
        .or_else(|| TimeZone::try_system().ok())
        .unwrap_or(TimeZone::UTC)
}

fn zoned(ms: i64, zone: &TimeZone) -> Option<jiff::Zoned> {
    Some(Timestamp::from_millisecond(ms).ok()?.to_zoned(zone.clone()))
}

/// The first instant of the day that holds `ms`, `days_back` days earlier.
/// A midnight skipped by a clock change is pushed forward, as `Date` does.
pub fn start_of_day_ms(ms: i64, days_back: i64, zone: &TimeZone) -> i64 {
    let day = zoned(ms, zone).and_then(|z| z.date().checked_sub(days_back.days()).ok()).unwrap_or(date(1970, 1, 1));
    day.to_zoned(zone.clone()).map_or(ms, |z| z.timestamp().as_millisecond())
}

/// The wall clock's hour, 0 to 23; 0 where the instant has no date.
pub fn hour_of(ms: i64, zone: &TimeZone) -> u32 {
    zoned(ms, zone).map_or(0, |z| u32::from(z.hour().unsigned_abs()))
}

/// `2026-11-28`.
pub fn day_of(ms: i64, zone: &TimeZone) -> String {
    zoned(ms, zone).map_or_else(String::new, |z| z.date().to_string())
}

/// `new Date(ms).toISOString()`; `None` where JavaScript would throw.
pub fn iso(ms: i64) -> Option<String> {
    let z = zoned(ms, &TimeZone::UTC)?;
    Some(format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        z.year(), z.month(), z.day(), z.hour(), z.minute(), z.second(), z.millisecond()
    ))
}

/// `Date.parse` of the ISO strings the server writes.
pub fn parse_iso(text: &str) -> Option<i64> {
    text.parse::<Timestamp>().ok().map(|t| t.as_millisecond())
}
