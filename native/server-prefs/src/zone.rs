//! The zone rules of `server/lib/device-time-zone.ts`, over the tz database
//! built into the binary.

use chrono::{Offset, TimeZone};
use chrono_tz::Tz;

use crate::js;

pub fn parse(name: &str) -> Option<Tz> {
    let name = js::trim(name);
    (!name.is_empty()).then(|| Tz::from_str_insensitive(name).ok()).flatten()
}

/// The setting, else `TZ`, else the system's own zone, else UTC.
pub fn device(chosen: Option<&str>) -> Tz {
    chosen
        .and_then(parse)
        .or_else(|| std::env::var("TZ").ok().and_then(|tz| parse(js::trim(&tz).trim_start_matches(':'))))
        .or_else(|| {
            let target = std::fs::read_link("/etc/localtime").ok()?;
            let target = target.to_string_lossy().into_owned();
            parse(&target[target.rfind("zoneinfo/")? + "zoneinfo/".len()..])
        })
        .or_else(|| iana_time_zone::get_timezone().ok().and_then(|name| parse(&name)))
        .unwrap_or(Tz::UTC)
}

/// The offset `zone` had at the instant `ms`.
pub fn offset_ms(ms: i64, zone: Tz) -> i64 {
    match chrono::DateTime::from_timestamp(ms.div_euclid(1000), 0) {
        Some(at) => i64::from(zone.offset_from_utc_datetime(&at.naive_utc()).fix().local_minus_utc()) * 1000,
        None => 0,
    }
}

/// `zonedWallToMs`: the instant a wall clock reading names. A reading the
/// change of time skips goes forward; one that happens twice takes the first.
pub fn wall_to_ms(wall_as_utc: i64, zone: Tz) -> i64 {
    const DAY: i64 = 86_400_000;
    let at = |ms: i64| offset_ms(ms.div_euclid(60_000) * 60_000, zone);
    let candidates = [-DAY, 0, DAY].map(|d| wall_as_utc - at(wall_as_utc + d));
    let real = candidates.iter().copied().filter(|c| c + at(*c) == wall_as_utc).min();
    real.unwrap_or_else(|| candidates.into_iter().max().unwrap_or(wall_as_utc))
}
