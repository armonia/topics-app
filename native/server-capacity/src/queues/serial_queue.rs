//! One job at a time per key, in the order of the calls (`server/lib/serial-queue.ts`).

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, PoisonError};

use tokio::sync::oneshot;
use tokio::task::JoinHandle;

type Tails = Arc<Mutex<HashMap<String, (u64, Option<oneshot::Receiver<()>>)>>>;

#[derive(Default, Clone)]
pub struct SerialQueue {
    tails: Tails,
    next: Arc<Mutex<u64>>,
}

impl SerialQueue {
    /// The job runs even if nobody awaits the handle, like a promise. A job that
    /// fails or panics does not stop the ones behind it. Needs a tokio runtime.
    pub fn enqueue<T, F>(&self, key: &str, job: F) -> JoinHandle<T>
    where
        T: Send + 'static,
        F: Future<Output = T> + Send + 'static,
    {
        let (done, tail) = oneshot::channel::<()>();
        let turn = {
            let mut next = self.next.lock().unwrap_or_else(PoisonError::into_inner);
            *next += 1;
            *next
        };
        let previous = {
            let mut tails = self.tails.lock().unwrap_or_else(PoisonError::into_inner);
            tails.insert(key.to_string(), (turn, Some(tail))).and_then(|(_, previous)| previous)
        };
        let tails = self.tails.clone();
        let key = key.to_string();
        tokio::spawn(async move {
            if let Some(previous) = previous {
                let _ = previous.await;
            }
            // Dropped on every way out, a panic included.
            let _release = Release { tails, key, turn, _done: done };
            job.await
        })
    }

    /// Keys with work queued or running.
    pub fn size(&self) -> usize {
        self.tails.lock().unwrap_or_else(PoisonError::into_inner).len()
    }
}

struct Release {
    tails: Tails,
    key: String,
    turn: u64,
    _done: oneshot::Sender<()>,
}

impl Drop for Release {
    fn drop(&mut self) {
        let mut tails = self.tails.lock().unwrap_or_else(PoisonError::into_inner);
        if tails.get(&self.key).is_some_and(|(turn, _)| *turn == self.turn) {
            tails.remove(&self.key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jobs_of_a_key_run_in_call_order_and_a_failure_does_not_stop_them() {
        let runtime = tokio::runtime::Builder::new_current_thread().build().expect("runtime");
        runtime.block_on(async {
            let queue = SerialQueue::default();
            let seen = Arc::new(Mutex::new(Vec::new()));
            let jobs: Vec<_> = (0..4)
                .map(|i| {
                    let seen = seen.clone();
                    queue.enqueue("k", async move {
                        tokio::task::yield_now().await;
                        seen.lock().unwrap_or_else(PoisonError::into_inner).push(i);
                        assert!(i != 1, "the second job fails");
                    })
                })
                .collect();
            assert_eq!(queue.size(), 1);
            let mut failed = 0;
            for job in jobs {
                failed += usize::from(job.await.is_err());
            }
            assert_eq!(failed, 1);
            assert_eq!(*seen.lock().unwrap_or_else(PoisonError::into_inner), vec![0, 1, 2, 3]);
            assert_eq!(queue.size(), 0);
        });
    }
}
