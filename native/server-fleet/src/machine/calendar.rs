//! The user's calendar for the health checks (`device-time-zone.ts`): the zone
//! they chose, else `$TZ`, else the system's, else UTC. Read at every call: the
//! computer can cross a border while the server runs.

use jiff::civil::date;
use jiff::tz::TimeZone;
use jiff::Timestamp;

use crate::api::machine::ZonedParts;
use crate::ports::machine::Calendar;

/// `ms` of an ISO 8601 instant with its offset.
pub fn parse_instant(text: &str) -> Option<i64> {
    topics_server_js::parse_iso_day(text)?.instant_or(|_| None)
}

/// `setting` returns the `time_zone` of the app settings.
pub struct LocalCalendar {
    setting: Box<dyn Fn() -> Option<String> + Send + Sync>,
}

impl LocalCalendar {
    pub fn new(setting: impl Fn() -> Option<String> + Send + Sync + 'static) -> Self {
        Self { setting: Box::new(setting) }
    }

    fn zone(&self) -> TimeZone {
        let named = |name: &str| TimeZone::get(name.trim()).ok().filter(|_| !name.trim().is_empty());
        (self.setting)()
            .as_deref()
            .and_then(named)
            .or_else(|| std::env::var("TZ").ok().and_then(|tz| named(tz.trim().trim_start_matches(':'))))
            .or_else(|| TimeZone::try_system().ok())
            .unwrap_or(TimeZone::UTC)
    }

    fn zoned(&self, ms: i64) -> Option<jiff::Zoned> {
        Some(Timestamp::from_millisecond(ms).ok()?.to_zoned(self.zone()))
    }
}

impl Calendar for LocalCalendar {
    fn zoned_parts(&self, ms: i64) -> ZonedParts {
        self.zoned(ms).map_or(ZonedParts { day: 1, month: 1, hour: 0 }, |z| ZonedParts {
            day: u32::from(z.day().unsigned_abs()),
            month: u32::from(z.month().unsigned_abs()),
            hour: u32::from(z.hour().unsigned_abs()),
        })
    }

    fn start_of_day_ms(&self, ms: i64) -> i64 {
        let day = self.zoned(ms).map(|z| z.date()).unwrap_or(date(1970, 1, 1));
        // A midnight skipped by a clock change is pushed forward, as `Date` does.
        day.to_zoned(self.zone()).map_or(ms, |z| z.timestamp().as_millisecond())
    }

    fn utc_offset_ms(&self, ms: i64) -> i64 {
        self.zoned(ms).map_or(0, |z| i64::from(z.offset().seconds()) * 1000)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_chosen_zone_moves_the_day() {
        // 2026-01-01T23:30:00Z is the 2nd in Rome and still the 1st in UTC.
        let at = parse_instant("2026-01-01T23:30:00Z").unwrap_or(0);
        let rome = LocalCalendar::new(|| Some("Europe/Rome".into()));
        assert_eq!((rome.zoned_parts(at).day, rome.zoned_parts(at).hour), (2, 0));
        assert_eq!(rome.utc_offset_ms(at), 3_600_000);
        assert_eq!(rome.start_of_day_ms(at), at - 30 * 60_000);
        let utc = LocalCalendar::new(|| Some("UTC".into()));
        assert_eq!(utc.zoned_parts(at).day, 1);
    }
}
