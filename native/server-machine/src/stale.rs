//! `server/lib/stale-cache.ts` for one key: stale-while-revalidate, single
//! flight. Without a cold-start fallback, which the one caller does not use.
//! [`Stale::get`] blocks: call it off the async threads.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

pub struct Read<V> {
    pub value: V,
    /// Older than the TTL: a refresh is under way.
    pub stale: bool,
    pub age: Duration,
}

struct State<V> {
    entry: Option<(Instant, V)>,
    /// The load under way: its number and when it started.
    running: Option<(u64, Instant)>,
    loads: u64,
}

struct Shared<V> {
    state: Mutex<State<V>>,
    done: Condvar,
}

pub struct Stale<V> {
    shared: Arc<Shared<V>>,
    ttl: Duration,
    /// Past it a load is abandoned and the old value kept.
    timeout: Duration,
}

fn lock<V>(state: &Mutex<State<V>>) -> MutexGuard<'_, State<V>> {
    state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl<V: Clone + Send + 'static> Stale<V> {
    pub fn new(ttl: Duration, timeout: Duration) -> Stale<V> {
        let state = State { entry: None, running: None, loads: 0 };
        Stale { shared: Arc::new(Shared { state: Mutex::new(state), done: Condvar::new() }), ttl, timeout }
    }

    /// Drops the value. A load already under way is kept, as in Bun.
    pub fn delete(&self) {
        lock(&self.shared.state).entry = None;
    }

    /// `None`: there is no value and the load failed or took too long.
    pub fn get(&self, load: impl FnOnce() -> Option<V> + Send + 'static) -> Option<Read<V>> {
        let mut state = lock(&self.shared.state);
        if let Some((at, value)) = &state.entry {
            let age = at.elapsed();
            let read = Read { value: value.clone(), stale: age >= self.ttl, age };
            if read.stale {
                self.refresh(&mut state, load);
            }
            return Some(read);
        }
        let (number, started) = self.refresh(&mut state, load);
        while state.running.is_some_and(|(n, _)| n == number) {
            let Some(left) = self.timeout.checked_sub(started.elapsed()) else { break };
            state = self.shared.done.wait_timeout(state, left).unwrap_or_else(|poisoned| poisoned.into_inner()).0;
        }
        state.entry.as_ref().map(|(at, value)| Read { value: value.clone(), stale: false, age: at.elapsed() })
    }

    /// Joins the load under way, or starts one on its own thread.
    fn refresh(&self, state: &mut State<V>, load: impl FnOnce() -> Option<V> + Send + 'static) -> (u64, Instant) {
        if let Some(running) = state.running.filter(|(_, started)| started.elapsed() < self.timeout) {
            return running;
        }
        state.loads += 1;
        let (number, started) = (state.loads, Instant::now());
        state.running = Some((number, started));
        let (shared, timeout) = (self.shared.clone(), self.timeout);
        let spawned = std::thread::Builder::new().name("stale-load".into()).spawn(move || {
            let value = catch_unwind(AssertUnwindSafe(load)).ok().flatten();
            let mut state = lock(&shared.state);
            if state.running.is_some_and(|(n, _)| n == number) {
                state.running = None;
                if let Some(value) = value.filter(|_| started.elapsed() < timeout) {
                    state.entry = Some((Instant::now(), value));
                }
            }
            shared.done.notify_all();
        });
        if spawned.is_err() {
            state.running = None;
        }
        (number, started)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LONG: Duration = Duration::from_secs(30);

    #[test]
    fn a_value_is_kept_until_deleted() {
        let cache = Stale::new(LONG, LONG);
        assert_eq!(cache.get(|| Some(1)).map(|r| r.value), Some(1));
        assert_eq!(cache.get(|| Some(2)).map(|r| (r.value, r.stale)), Some((1, false)));
        cache.delete();
        assert_eq!(cache.get(|| Some(3)).map(|r| r.value), Some(3));
    }

    #[test]
    fn an_old_value_is_served_and_a_failed_load_keeps_it() {
        let cache = Stale::new(Duration::ZERO, LONG);
        assert_eq!(cache.get(|| Some(1)).map(|r| r.value), Some(1));
        assert_eq!(cache.get(|| None).map(|r| (r.value, r.stale)), Some((1, true)));
    }

    #[test]
    fn a_cold_load_that_fails_panics_or_hangs_answers_nothing() {
        let cache: Stale<u8> = Stale::new(LONG, Duration::from_millis(20));
        assert!(cache.get(|| None).is_none());
        assert!(cache.get(|| panic!("boom")).is_none());
        assert!(cache
            .get(|| {
                std::thread::sleep(Duration::from_millis(200));
                Some(1)
            })
            .is_none());
    }
}
