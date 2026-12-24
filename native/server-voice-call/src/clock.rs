//! The real clock of a call (`runClock` of `call.ts`): a tick every 60 ms,
//! catching up in a burst when the host was late.

use crate::rules::CLOCK_MS;

pub struct Clock {
    next: f64,
}

impl Clock {
    pub fn new(now: f64) -> Self {
        Self { next: now }
    }

    /// How many ticks to run now.
    pub fn due(&mut self, now: f64) -> u32 {
        let mut n = 0;
        while self.next <= now && n < 50 {
            self.next += CLOCK_MS;
            n += 1;
        }
        // a stall longer than a second is not caught up: that audio is already old
        if self.next <= now {
            self.next = now + CLOCK_MS;
        }
        n
    }

    /// Milliseconds to sleep before the next `due`.
    pub fn wait(&self, now: f64) -> f64 {
        (self.next - now).max(0.0)
    }
}
