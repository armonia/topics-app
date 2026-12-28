//! `server/usage/quota-use-shared.ts`: the answer kept ready. Five minutes old
//! at most, a stale one served at once and counted again behind; only the first
//! reader waits. A count that left days pending starts the next one by itself,
//! while that gets somewhere.

use std::sync::{Arc, Condvar, Mutex, MutexGuard};

use serde_json::Value;

use super::js;

const TTL_MS: f64 = 5.0 * 60_000.0;

/// Counts the three windows at an instant. Runs on its own thread.
pub type QuotaUseRunner = Arc<dyn Fn(f64) -> Result<Value, String> + Send + Sync>;

#[derive(Default)]
struct Slot {
    at: f64,
    book: Option<Arc<Value>>,
    pending: bool,
    done: u64,
    error: String,
}

type Held = Arc<(Mutex<Slot>, Condvar)>;

#[derive(Clone)]
pub struct SharedQuotaUse {
    runner: QuotaUseRunner,
    held: Arc<Mutex<Held>>,
}

fn lock(held: &Held) -> MutexGuard<'_, Slot> {
    held.0.lock().unwrap_or_else(|e| e.into_inner())
}

fn pending_days(book: &Value) -> Option<u64> {
    book["30"]["pendingDays"].as_u64()
}

impl SharedQuotaUse {
    pub fn new(runner: QuotaUseRunner) -> Self {
        Self { runner, held: Arc::default() }
    }

    fn current(&self) -> Held {
        self.held.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Starts a count unless one is running; returns the run to wait for.
    fn start(&self, held: &Held, now: f64) -> u64 {
        let mut slot = lock(held);
        let target = slot.done + 1;
        if slot.pending {
            return target;
        }
        slot.pending = true;
        drop(slot);
        let (this, held) = (self.clone(), held.clone());
        std::thread::spawn(move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (this.runner)(now)))
                .unwrap_or_else(|_| Err("the count panicked".into()));
            let mut again = false;
            let mut slot = lock(&held);
            match outcome {
                Ok(book) => {
                    // Where the days cannot be kept (a full disk), every run leaves the same ones pending.
                    let before = slot.book.as_ref().and_then(|b| pending_days(b)).unwrap_or(u64::MAX);
                    again = pending_days(&book).is_some_and(|left| left > 0 && left < before);
                    slot.book = Some(Arc::new(book));
                    slot.at = now;
                }
                Err(why) => {
                    eprintln!("[quota-use] recount failed: {why}");
                    slot.error = why;
                }
            }
            slot.pending = false;
            slot.done += 1;
            held.1.notify_all();
            drop(slot);
            // A dropped answer is nobody's: its backlog is not worth another run.
            if again && Arc::ptr_eq(&held, &this.current()) {
                this.start(&held, js::now_ms());
            }
        });
        target
    }

    /// The three windows. Blocks only while there is nothing to serve yet.
    pub fn read(&self, now: f64) -> Result<Arc<Value>, String> {
        let held = self.current();
        let kept = {
            let slot = lock(&held);
            match &slot.book {
                Some(book) if now - slot.at < TTL_MS => return Ok(book.clone()),
                book => book.clone(),
            }
        };
        let run = self.start(&held, now);
        if let Some(book) = kept {
            return Ok(book);
        }
        let mut slot = lock(&held);
        while slot.done < run {
            slot = held.1.wait(slot).unwrap_or_else(|e| e.into_inner());
        }
        slot.book.clone().ok_or_else(|| slot.error.clone())
    }

    /// Forgets the answer: the next reader waits for a new one.
    pub fn drop_answer(&self) {
        *self.held.lock().unwrap_or_else(|e| e.into_inner()) = Held::default();
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Duration;

    use serde_json::json;

    use super::*;

    /// Runs made when the count leaves `left(run)` days pending.
    fn runs(left: fn(u64) -> u64) -> u64 {
        let made = Arc::new(AtomicU64::new(0));
        let counter = made.clone();
        let shared = SharedQuotaUse::new(Arc::new(move |_| {
            let run = counter.fetch_add(1, Ordering::SeqCst) + 1;
            Ok(json!({ "30": { "pendingDays": left(run) } }))
        }));
        shared.read(1000.0).expect("counted");
        std::thread::sleep(Duration::from_millis(200));
        made.load(Ordering::SeqCst)
    }

    #[test]
    fn pending_days_follow_by_themselves() {
        assert_eq!(runs(|run| 3 - run.min(3)), 3);
    }

    #[test]
    fn days_that_cannot_be_kept_do_not_count_for_ever() {
        assert_eq!(runs(|_| 22), 2);
    }
}
