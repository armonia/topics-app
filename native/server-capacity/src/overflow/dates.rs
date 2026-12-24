//! `Date.parse` and the wall clock of the machine.

use std::sync::LazyLock;

use regex::{Captures, Regex};
use topics_server_core::rusqlite::Connection;

use crate::js_compat::fixed;

const DAY_MS: i64 = 86_400_000;

static ISO: LazyLock<Regex> = LazyLock::new(|| {
    fixed(r"^([+-][0-9]{6}|[0-9]{4})(?:-([0-9]{2})(?:-([0-9]{2})(?:[Tt ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?([Zz]|[+-][0-9]{2}:?[0-9]{2})?)?)?)?$")
});

fn field(found: &Captures<'_>, index: usize) -> Option<i64> {
    found.get(index).and_then(|m| m.as_str().parse().ok())
}

/// Days from 1970-01-01 (Howard Hinnant's algorithm).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}

/// `Date.parse` for ISO text and for what SQLite writes (`2026-08-12 10:00:00`,
/// local time). Day 31 of a shorter month runs into the next one, as in Bun.
/// The free forms (`Aug 12 2026`, `2026-8-1`, a date after a space) read as invalid here.
pub fn parse(text: &str) -> Option<i64> {
    let found = ISO.captures(text)?;
    if found.get(1).is_some_and(|y| y.as_str() == "-000000") {
        return None;
    }
    let year = field(&found, 1)?;
    let (month, day) = (field(&found, 2).unwrap_or(1), field(&found, 3).unwrap_or(1));
    let (hour, minute, second) = (field(&found, 4).unwrap_or(0), field(&found, 5).unwrap_or(0), field(&found, 6).unwrap_or(0));
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 24 || minute > 59 || second > 59 {
        return None;
    }
    let milli: i64 = found.get(7).map_or("0".to_string(), |f| format!("{:0<3}", &f.as_str()[..f.len().min(3)])).parse().ok()?;
    if hour == 24 && (minute, second, milli) != (0, 0, 0) {
        return None;
    }
    let wall = days_from_civil(year, month, day) * DAY_MS + hour * 3_600_000 + minute * 60_000 + second * 1000 + milli;
    match found.get(8).map(|z| z.as_str()) {
        Some("Z" | "z") => Some(wall),
        Some(zone) => {
            let digits: String = zone.chars().filter(char::is_ascii_digit).collect();
            let (h, m): (i64, i64) = (digits.get(..2)?.parse().ok()?, digits.get(2..)?.parse().ok()?);
            if h > 23 || m > 59 {
                return None;
            }
            let shift = (h * 60 + m) * 60_000;
            Some(if zone.starts_with('-') { wall + shift } else { wall - shift })
        }
        None if found.get(4).is_some() => Some(from_wall(wall)),
        None => Some(wall),
    }
}

thread_local! {
    static CLOCK: Option<Connection> = Connection::open_in_memory().ok();
}

/// Milliseconds east of UTC at an instant. SQLite already asks the system for
/// it on every platform (`localtime`), so no other library comes in for it.
fn offset(ms: i64) -> i64 {
    let seconds = ms.div_euclid(1000);
    CLOCK.with(|clock| {
        clock
            .as_ref()
            .and_then(|db| {
                db.query_row("SELECT CAST(strftime('%s', ?1, 'unixepoch', 'localtime') AS INTEGER)", [seconds], |row| row.get::<_, Option<i64>>(0)).ok()?
            })
            .map_or(0, |local| (local - seconds) * 1000)
    })
}

/// Local time to an instant. An hour that happens twice, or never, is read with
/// the offset in force before the change, as JavaScript does.
fn from_wall(wall: i64) -> i64 {
    let (before, after) = (offset(wall - DAY_MS), offset(wall + DAY_MS));
    if before != after && offset(wall - before) != before && offset(wall - after) == after {
        return wall - after;
    }
    wall - before
}

/// Hours and minutes of this machine's clock, 24 h; an unreadable time comes back as it is.
pub fn format_clock(iso: &str) -> String {
    let Some(ms) = parse(iso) else { return iso.to_string() };
    let minutes = (ms + offset(ms)).div_euclid(60_000).rem_euclid(1440);
    format!("{:02}:{:02}", minutes / 60, minutes % 60)
}

#[cfg(test)]
mod tests {
    use super::*;
    use topics_server_core::js::iso_time;

    #[test]
    fn dates_are_read_as_bun_reads_them() {
        for (text, expected) in [
            ("2026", "2026-01-01T00:00:00.000Z"),
            ("2026-08", "2026-08-01T00:00:00.000Z"),
            ("2026-08-12", "2026-08-12T00:00:00.000Z"),
            ("2026-08-12T10:00Z", "2026-08-12T10:00:00.000Z"),
            ("2026-08-12 10:00:00Z", "2026-08-12T10:00:00.000Z"),
            ("2026-08-12T10:00:00.1Z", "2026-08-12T10:00:00.100Z"),
            ("2026-08-12T10:00:00.1239999Z", "2026-08-12T10:00:00.123Z"),
            ("2026-08-12T24:00:00Z", "2026-08-13T00:00:00.000Z"),
            ("2026-02-30", "2026-03-02T00:00:00.000Z"),
            ("2026-08-12T10:00:00+0200", "2026-08-12T08:00:00.000Z"),
            ("2026-08-12T10:00:00-05:30", "2026-08-12T15:30:00.000Z"),
            ("+002026-08-12T10:00:00Z", "2026-08-12T10:00:00.000Z"),
            ("-000001-01-01T00:00:00Z", "-000001-01-01T00:00:00.000Z"),
        ] {
            assert_eq!(parse(text).map(iso_time).as_deref(), Some(expected), "{text}");
        }
        for text in [
            "", "abc", "2026-08-12T", "2026-08-12T10Z", "2026-08-12T24:00:01Z", "2026-13-01", "2026-08-32", "2026-08-12T10:60Z", "2026-08-12T10:00:60Z",
            "2026-08-12T10:00:00,123Z", "2026-08-12T10:00:00.Z", "2026-08-12T10:00:00+02", "2026-08-12T10:00:00+24:00", " 2026-08-12T10:00:00Z", "2026-08-12T10:00:00Z ", "-000000-01-01T00:00:00Z",
        ] {
            assert_eq!(parse(text), None, "{text}");
        }
    }

    #[test]
    fn local_time_goes_there_and_back_and_the_clock_shows_it() {
        // Whatever zone the machine is in: the same wall time comes out of it.
        for wall in ["2026-01-15T06:40:00", "2026-07-15 23:05:59", "2026-12-31T00:00"] {
            let ms = parse(wall).unwrap();
            assert_eq!(iso_time(ms + offset(ms))[..16], wall.replace(' ', "T")[..16]);
            assert_eq!(format_clock(wall), wall[11..16]);
        }
        assert_eq!(format_clock("soon"), "soon");
        assert_eq!(format_clock(""), "");
    }
}
