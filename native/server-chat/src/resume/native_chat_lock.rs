//! `server/services/native-chat-lock.ts`: one lock per native-chat checkout,
//! shared by a turn starting and the sweep removing it.

use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Tickets of one checkout: callers run in arrival order.
#[derive(Default)]
struct Queue {
    /// Next ticket, ticket being served.
    turn: Mutex<(u64, u64)>,
    moved: Condvar,
}

type LiveSource = Box<dyn Fn() -> Vec<String> + Send + Sync>;

#[derive(Default)]
pub struct NativeChatLocks {
    queues: Mutex<HashMap<String, Arc<Queue>>>,
    claims: Mutex<HashMap<String, f64>>,
    live: Mutex<Option<LiveSource>>,
}

struct Served<'a> {
    locks: &'a NativeChatLocks,
    id: &'a str,
    queue: Arc<Queue>,
}

impl Drop for Served<'_> {
    fn drop(&mut self) {
        let mut queues = lock(&self.locks.queues);
        let mut turn = lock(&self.queue.turn);
        turn.1 += 1;
        if turn.0 == turn.1 {
            queues.remove(self.id);
        }
        self.queue.moved.notify_all();
    }
}

impl NativeChatLocks {
    /// Runs `f` alone for checkout `id`.
    pub fn with_lock<T>(&self, id: &str, f: impl FnOnce() -> T) -> T {
        let (queue, ticket) = {
            let mut queues = lock(&self.queues);
            let queue = queues.entry(id.to_string()).or_default().clone();
            let mut turn = lock(&queue.turn);
            let ticket = turn.0;
            turn.0 += 1;
            drop(turn);
            (queue, ticket)
        };
        let mut turn = lock(&queue.turn);
        while turn.1 != ticket {
            turn = queue.moved.wait(turn).unwrap_or_else(PoisonError::into_inner);
        }
        drop(turn);
        let _served = Served { locks: self, id, queue };
        f()
    }

    /// A turn is about to use checkout `id` (call under the lock).
    pub fn claim(&self, id: &str, at: f64) {
        lock(&self.claims).insert(id.to_string(), at);
    }

    /// When a turn last claimed the checkout, or -infinity.
    pub fn last_claim(&self, id: &str) -> f64 {
        lock(&self.claims).get(id).copied().unwrap_or(f64::NEG_INFINITY)
    }

    pub fn set_live_source(&self, source: Option<LiveSource>) {
        *lock(&self.live) = source;
    }

    pub fn is_live(&self, id: &str) -> bool {
        lock(&self.live).as_ref().is_some_and(|source| source().iter().any(|k| k == id))
    }
}
