//! A few places, given in the order they were asked for.

use std::collections::VecDeque;
use std::sync::{Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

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
        Self {
            max: max.max(1),
            state: Mutex::default(),
            freed: Condvar::new(),
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn take(&self) -> Slot<'_> {
        let mut turn = self.queue();
        loop {
            if let Some(slot) = turn.wait(Duration::from_secs(60)) {
                return slot;
            }
        }
    }

    /// Gets in line. Whoever drops the turn without a place has left it.
    pub fn queue(&self) -> Turn<'_> {
        let mut state = self.state();
        let ticket = state.next;
        state.next += 1;
        state.waiting.push_back(ticket);
        Turn {
            slots: self,
            ticket,
        }
    }
}

/// A turn in the line.
pub struct Turn<'a> {
    slots: &'a Slots,
    ticket: u64,
}

impl<'a> Turn<'a> {
    /// The place, when it comes within `patience`. The turn is kept otherwise.
    pub fn wait(&mut self, patience: Duration) -> Option<Slot<'a>> {
        let slots = self.slots;
        let until = Instant::now() + patience;
        let mut state = slots.state();
        while state.active >= slots.max || state.waiting.front() != Some(&self.ticket) {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return None;
            }
            state = slots
                .freed
                .wait_timeout(state, left)
                .unwrap_or_else(|p| p.into_inner())
                .0;
        }
        state.waiting.pop_front();
        state.active += 1;
        drop(state);
        // The next in line may have a place too.
        slots.freed.notify_all();
        Some(Slot(slots))
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.slots.state().waiting.retain(|t| *t != self.ticket);
        self.slots.freed.notify_all();
    }
}

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        self.0.state().active -= 1;
        self.0.freed.notify_all();
    }
}
