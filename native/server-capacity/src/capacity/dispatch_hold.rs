//! A hold on the periodic reconcile of the dispatcher, for the end-to-end bench
//! only: it stages a card "at work" with no turn behind it, a state the
//! reconcile rightly undoes. It expires on its own and the test reset drops it.

use std::sync::Mutex;

use super::{lock, num};

/// The longest hold a caller can ask for.
pub const DISPATCH_HOLD_MAX_MS: f64 = 120_000.0;

/// One per server.
#[derive(Default)]
pub struct DispatchHold {
    held_until: Mutex<f64>,
}

impl DispatchHold {
    /// Suspends the reconcile for `ms`, capped. Returns the deadline.
    pub fn hold(&self, ms: f64, now: f64) -> f64 {
        let window = num::max(0.0, num::min(ms, DISPATCH_HOLD_MAX_MS));
        let until = if window == 0.0 { 0.0 } else { now + window };
        *lock(&self.held_until) = until;
        until
    }

    pub fn held(&self, now: f64) -> bool {
        now < *lock(&self.held_until)
    }

    pub fn release(&self) {
        *lock(&self.held_until) = 0.0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_is_off_until_someone_asks_for_it() {
        assert!(!DispatchHold::default().held(1_000.0));
    }

    #[test]
    fn it_holds_for_the_window_and_then_lets_go_on_its_own() {
        let hold = DispatchHold::default();
        assert_eq!(hold.hold(5_000.0, 1_000.0), 6_000.0);
        assert!(hold.held(5_999.0));
        assert!(!hold.held(6_000.0));
    }

    #[test]
    fn it_caps_a_window_that_would_park_the_dispatcher_for_good() {
        assert_eq!(DispatchHold::default().hold(3_600_000.0, 0.0), DISPATCH_HOLD_MAX_MS);
    }

    #[test]
    fn the_reset_and_a_zero_window_both_drop_it() {
        let hold = DispatchHold::default();
        hold.hold(60_000.0, 1_000.0);
        hold.release();
        assert!(!hold.held(2_000.0));
        hold.hold(60_000.0, 1_000.0);
        hold.hold(0.0, 1_000.0);
        assert!(!hold.held(1_000.0));
    }
}
