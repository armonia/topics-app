//! One line per repository: work on a checkout runs in the order it was asked.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};

#[derive(Default)]
struct State {
    next: u64,
    lanes: HashMap<String, VecDeque<u64>>,
}

#[derive(Clone, Default)]
pub(super) struct RepoQueue(Arc<(Mutex<State>, Condvar)>);

/// A place in a lane, given back when dropped, a panic included.
pub(super) struct Place {
    queue: RepoQueue,
    key: String,
    number: u64,
}

impl RepoQueue {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0 .0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Takes the next place without waiting for it.
    pub(super) fn enter(&self, key: &str) -> Place {
        let mut state = self.state();
        let number = state.next;
        state.next += 1;
        state
            .lanes
            .entry(key.to_owned())
            .or_default()
            .push_back(number);
        Place {
            queue: self.clone(),
            key: key.to_owned(),
            number,
        }
    }

    /// Runs `work` when every earlier place of this lane has been given back.
    pub(super) fn run<T>(&self, key: &str, work: impl FnOnce() -> T) -> T {
        let place = self.enter(key);
        place.wait();
        work()
    }
}

impl Place {
    pub(super) fn wait(&self) {
        let mut state = self.queue.state();
        while state
            .lanes
            .get(&self.key)
            .and_then(|lane| lane.front())
            .is_some_and(|first| *first != self.number)
        {
            state = self
                .queue
                .0
                 .1
                .wait(state)
                .unwrap_or_else(PoisonError::into_inner);
        }
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        let mut state = self.queue.state();
        if let Some(lane) = state.lanes.get_mut(&self.key) {
            lane.retain(|n| *n != self.number);
            if lane.is_empty() {
                state.lanes.remove(&self.key);
            }
        }
        drop(state);
        self.queue.0 .1.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn a_lane_is_served_in_order_and_another_lane_does_not_wait() {
        let queue = RepoQueue::default();
        let first = queue.enter("a");
        let second = queue.enter("a");
        let (said, heard) = mpsc::channel();
        let waiting = std::thread::spawn({
            let said = said.clone();
            move || {
                second.wait();
                let _ = said.send("second");
            }
        });
        queue.run("b", || said.send("other lane")).ok();
        assert_eq!(heard.recv_timeout(Duration::from_secs(5)), Ok("other lane"));
        assert!(heard.recv_timeout(Duration::from_millis(50)).is_err());
        drop(first);
        assert_eq!(heard.recv_timeout(Duration::from_secs(5)), Ok("second"));
        assert!(waiting.join().is_ok());
        assert!(queue.state().lanes.is_empty());
    }

    #[test]
    fn work_that_panics_gives_its_place_back() {
        let queue = RepoQueue::default();
        let broken = queue.clone();
        assert!(
            std::thread::spawn(move || broken.run("a", || std::panic::panic_any("broken")))
                .join()
                .is_err()
        );
        assert_eq!(queue.run("a", || 1), 1);
    }
}
