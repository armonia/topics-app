//! `server/usage/quota-use-shared.ts`: the answer kept ready. Two minutes old
//! at most, a stale one served at once and counted again behind; only the first
//! reader waits. A count that left days pending starts the next one by itself.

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
                    again = book["30"]["pendingDays"].as_u64().is_some_and(|d| d > 0);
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
