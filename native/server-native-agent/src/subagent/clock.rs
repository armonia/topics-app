//! Time as this module sees it: injected, so that timers can be driven by a test.

use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

pub type Sleep = Pin<Box<dyn Future<Output = ()> + Send>>;

pub trait Clock: Send + Sync {
    fn now_ms(&self) -> i64;
    fn sleep(&self, ms: u64) -> Sleep;
}

/// The wall clock at its start plus tokio's monotonic time, so that a paused
/// runtime moves `now` together with the timers.
pub struct TokioClock {
    base_ms: i64,
    start: tokio::time::Instant,
}

impl Default for TokioClock {
    fn default() -> Self {
        Self::starting_at(topics_server_core::js::now_ms())
    }
}

impl TokioClock {
    pub fn starting_at(base_ms: i64) -> Self {
        Self { base_ms, start: tokio::time::Instant::now() }
    }
}

impl Clock for TokioClock {
    fn now_ms(&self) -> i64 {
        self.base_ms + self.start.elapsed().as_millis() as i64
    }

    fn sleep(&self, ms: u64) -> Sleep {
        Box::pin(tokio::time::sleep(Duration::from_millis(ms)))
    }
}

/// `Date.parse` of the ISO shapes the server writes; `None` where it gives NaN.
pub fn parse_iso(s: &str) -> Option<i64> {
    topics_server_js::parse_iso_day(s).map(|date| date.utc_ms())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_times_round_trip() {
        for ms in [0, 1_767_323_045_007, 951_782_400_000] {
            assert_eq!(parse_iso(&topics_server_core::js::iso_time(ms)), Some(ms));
        }
        assert_eq!(parse_iso("2026-12-10T12:00:00+02:00"), parse_iso("2026-12-10T10:00:00Z"));
        assert_eq!(parse_iso(""), None);
        assert_eq!(parse_iso("yesterday"), None);
    }
}
