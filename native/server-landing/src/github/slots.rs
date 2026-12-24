//! A few places, given in the order they were asked for.

use std::collections::VecDeque;
use std::sync::{Condvar, Mutex, MutexGuard};

#[derive(Default)]
struct State {
    active: usize,
    next: u64,
    waiting: VecDeque<u64>,
}

pub struct Slots {
    max: usize,
    state: Mutex<State>,
    freed: Condvar,
}

/// A place, given back when dropped.
pub struct Slot<'a>(&'a Slots);

impl Slots {
    pub fn new(max: usize) -> Self {
        Self { max: max.max(1), state: Mutex::default(), freed: Condvar::new() }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn take(&self) -> Slot<'_> {
        let mut state = self.state();
        let ticket = state.next;
        state.next += 1;
        state.waiting.push_back(ticket);
        while state.active >= self.max || state.waiting.front() != Some(&ticket) {
            state = self.freed.wait(state).unwrap_or_else(|p| p.into_inner());
        }
        state.waiting.pop_front();
        state.active += 1;
        drop(state);
        // The next in line may have a place too.
        self.freed.notify_all();
        Slot(self)
    }
}

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        self.0.state().active -= 1;
        self.0.freed.notify_all();
    }
}
