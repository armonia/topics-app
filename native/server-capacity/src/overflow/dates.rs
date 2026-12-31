//! `Date.parse` and the wall clock of the machine.

use topics_server_core::rusqlite::Connection;

const DAY_MS: i64 = 86_400_000;

/// `Date.parse` for ISO text and for what SQLite writes (`2026-08-12 10:00:00`,
/// local time). Day 31 of a shorter month runs into the next one, as in Bun.
/// The free forms (`Aug 12 2026`, `2026-8-1`) read as invalid here.
pub fn parse(text: &str) -> Option<i64> {
    topics_server_js::parse_iso(text)?.instant_or(|wall| Some(from_wall(wall)))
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
