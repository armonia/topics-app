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
    let b = s.as_bytes();
    let num = |from: usize, len: usize| -> Option<i64> {
        let part = b.get(from..from + len)?;
        part.iter().try_fold(0i64, |n, c| c.is_ascii_digit().then(|| n * 10 + i64::from(c - b'0')))
    };
    let sep = |at: usize, c: u8| (b.get(at) == Some(&c)).then_some(());
    let (year, month, day) = (num(0, 4)?, num(5, 2)?, num(8, 2)?);
    sep(4, b'-')?;
    sep(7, b'-')?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    // Civil date to days since 1970 (Howard Hinnant's algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let mut ms = (era * 146_097 + doe - 719_468) * 86_400_000;
    if b.len() == 10 {
        return Some(ms);
    }
    if !matches!(b.get(10), Some(b'T' | b' ')) {
        return None;
    }
    let (hour, minute) = (num(11, 2)?, num(14, 2)?);
    sep(13, b':')?;
    if hour > 24 || minute > 59 {
        return None;
    }
    ms += hour * 3_600_000 + minute * 60_000;
    let mut at = 16;
    if b.get(at) == Some(&b':') {
        let second = num(at + 1, 2)?;
        if second > 59 {
            return None;
        }
        ms += second * 1000;
        at += 3;
        if b.get(at) == Some(&b'.') {
            at += 1;
            let digits = b.get(at..)?.iter().take_while(|c| c.is_ascii_digit()).count();
            if digits == 0 {
                return None;
            }
            let mut scale = 100;
            for c in &b[at..at + digits.min(3)] {
                ms += i64::from(c - b'0') * scale;
                scale /= 10;
            }
            at += digits;
        }
    }
    match b.get(at) {
        None => Some(ms),
        Some(b'Z') if b.len() == at + 1 => Some(ms),
        Some(sign @ (b'+' | b'-')) if b.len() == at + 6 => {
            let offset = num(at + 1, 2)? * 3_600_000 + num(at + 4, 2)? * 60_000;
            Some(if *sign == b'+' { ms - offset } else { ms + offset })
        }
        _ => None,
    }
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
