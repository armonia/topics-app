//! `server/lib/serial-queue.ts`: one job at a time per key, in order of arrival.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};

pub(super) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Default)]
struct Lines {
    next: u64,
    waiting: HashMap<String, VecDeque<u64>>,
}

#[derive(Default)]
pub struct SerialQueue {
    lines: Mutex<Lines>,
    moved: Condvar,
}

/// A place in the line of a key, given up when dropped.
pub struct Turn {
    queue: Arc<SerialQueue>,
    key: String,
    id: u64,
}

impl SerialQueue {
    /// Takes the place now; [`Turn::wait`] blocks until it is the first one.
    pub fn join(self: &Arc<Self>, key: &str) -> Turn {
        let mut lines = lock(&self.lines);
        lines.next += 1;
        let id = lines.next;
        lines.waiting.entry(key.to_owned()).or_default().push_back(id);
        Turn { queue: Arc::clone(self), key: key.to_owned(), id }
    }
}

impl Turn {
    pub fn wait(&self) {
        let mut lines = lock(&self.queue.lines);
        while lines.waiting.get(&self.key).and_then(VecDeque::front) != Some(&self.id) {
            lines = self.queue.moved.wait(lines).unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        let mut lines = lock(&self.queue.lines);
        if let Some(line) = lines.waiting.get_mut(&self.key) {
            line.retain(|id| *id != self.id);
            if line.is_empty() {
                lines.waiting.remove(&self.key);
            }
        }
        self.queue.moved.notify_all();
    }
}
