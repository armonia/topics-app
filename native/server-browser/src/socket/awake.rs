//! The desktop app stays awake while a chat is working, and only then (IDLE-09).
//!
//! Out of sight, macOS suspends the window's page after some 8 s: the person comes
//! back to old states and to a queue of frames to work off. One hold of a fixed
//! name keeps it running; the shell tells the page it is unseen, so it paints
//! nothing (IDLE-08).
//!
//! Nothing here outlives the connection: the shell drops its holds with it, and
//! this side forgets its own, so the next app is asked again.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;
use tokio::time::Instant;

use super::ShellLink;
use crate::cdp::lock;

/// No tab, chat or card is called this: no page's release can end the hold.
pub const WORKING_HOLD: &str = "window-while-working";
/// Turns follow each other closely: the window sleeps only after a real pause.
pub const WORKING_GRACE: Duration = Duration::from_secs(2 * 60);

pub struct WindowAwake {
    link: Arc<ShellLink>,
    /// While held: when somebody was last seen working.
    worked_at: Mutex<Option<Instant>>,
}

impl WindowAwake {
    pub fn new(link: Arc<ShellLink>) -> Arc<Self> {
        let awake = Arc::new(Self { link: link.clone(), worked_at: Mutex::default() });
        let weak = Arc::downgrade(&awake);
        link.on_closed(Box::new(move || {
            if let Some(awake) = weak.upgrade() {
                *lock(&awake.worked_at) = None;
            }
        }));
        awake
    }

    /// Without an app there is nobody to keep awake, and nothing to look at.
    pub fn listening(&self) -> bool {
        self.link.connected()
    }

    /// One look at the machine. `on_mains` is asked only when the answer matters;
    /// on battery the window sleeps like any other, at once.
    pub fn look(&self, working: bool, on_mains: impl FnOnce() -> bool) {
        let mut worked_at = lock(&self.worked_at);
        if !working && worked_at.is_none() {
            return;
        }
        let paused = worked_at.is_some_and(|at| at.elapsed() >= WORKING_GRACE);
        if (!working && paused) || !on_mains() {
            if worked_at.take().is_some() {
                self.link.send(&json!({ "op": "release", "contextId": WORKING_HOLD }));
            }
        } else if working && (worked_at.is_some() || self.link.send(&json!({ "op": "hold", "contextId": WORKING_HOLD }))) {
            *worked_at = Some(Instant::now());
        }
    }
}

/// `pmset -g batt`: the line that names the source in use. Anything else is not
/// mains: unknown never keeps a laptop awake.
pub fn is_on_mains(pmset: &str) -> bool {
    pmset.lines().any(|line| line.starts_with("Now drawing from") && line.contains("'AC Power'"))
}

#[cfg(test)]
mod tests {
    use futures_util::{FutureExt as _, StreamExt as _};

    use super::super::ShellOrders;
    use super::*;

    fn said(orders: &mut ShellOrders) -> Vec<String> {
        std::iter::from_fn(|| orders.next().now_or_never().flatten())
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line.expect("infallible").trim()).ok())
            .map(|order| {
                assert_eq!(order["contextId"], WORKING_HOLD);
                order["op"].as_str().expect("an op").to_owned()
            })
            .collect()
    }

    fn desk() -> (Arc<WindowAwake>, ShellOrders) {
        let link = Arc::new(ShellLink::default());
        let orders = link.open().expect("the app");
        (WindowAwake::new(link), orders)
    }

    /// @covers IDLE-09
    #[tokio::test(start_paused = true)]
    async fn one_hold_while_somebody_works_and_a_release_two_minutes_after_the_last() {
        let (awake, mut orders) = desk();
        awake.look(false, || unreachable!("nobody works: the power is not read"));
        assert!(said(&mut orders).is_empty());
        awake.look(true, || true);
        assert_eq!(said(&mut orders), ["hold"]);
        // More turns, for longer than the grace: nothing more to say.
        for _ in 0..60 {
            tokio::time::advance(Duration::from_secs(5)).await;
            awake.look(true, || true);
        }
        assert!(said(&mut orders).is_empty());
        tokio::time::advance(WORKING_GRACE - Duration::from_secs(1)).await;
        awake.look(false, || true);
        assert!(said(&mut orders).is_empty(), "a short pause does not put it to sleep");
        // A turn in the pause starts the two minutes over.
        awake.look(true, || true);
        tokio::time::advance(WORKING_GRACE - Duration::from_secs(1)).await;
        awake.look(false, || true);
        assert!(said(&mut orders).is_empty());
        tokio::time::advance(Duration::from_secs(1)).await;
        awake.look(false, || true);
        awake.look(false, || true);
        assert_eq!(said(&mut orders), ["release"]);
    }

    /// @covers IDLE-09
    #[tokio::test(start_paused = true)]
    async fn on_battery_it_is_not_held_and_unplugging_lets_it_go_at_once() {
        let (awake, mut orders) = desk();
        awake.look(true, || false);
        assert!(said(&mut orders).is_empty());
        awake.look(true, || true);
        awake.look(true, || false);
        awake.look(true, || false);
        assert_eq!(said(&mut orders), ["hold", "release"]);
        awake.look(true, || true);
        assert_eq!(said(&mut orders), ["hold"], "plugged in again");
    }

    /// The shell drops its holds with the connection (`release_all`).
    ///
    /// @covers IDLE-09
    #[tokio::test(start_paused = true)]
    async fn a_lost_connection_leaves_no_hold_and_the_next_app_is_asked_again() {
        let (awake, mut orders) = desk();
        awake.look(true, || true);
        assert_eq!(said(&mut orders), ["hold"]);
        drop(orders);
        assert!(!awake.listening());
        awake.look(true, || true);
        let mut next = awake.link.open().expect("the app came back");
        awake.look(false, || true);
        assert!(said(&mut next).is_empty(), "nobody works any more: nothing to hold, nothing to end");
        awake.look(true, || true);
        assert_eq!(said(&mut next), ["hold"]);
    }

    /// @covers IDLE-09
    #[test]
    fn only_a_mains_line_is_mains() {
        assert!(is_on_mains("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged\n"));
        assert!(!is_on_mains("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t80%; discharging\n"));
        assert!(!is_on_mains(""));
    }
}
