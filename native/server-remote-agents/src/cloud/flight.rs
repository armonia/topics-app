//! One run at a time of an asynchronous job, shared by whoever asks meanwhile:
//! the `inFlight ??= job().finally(() => { inFlight = null })` of the Bun server.

use std::future::Future;
use std::sync::{Arc, Mutex};

use tokio::sync::watch;

use super::lock;

#[derive(Clone, Default)]
pub(crate) struct Flight(Arc<Mutex<Option<watch::Receiver<()>>>>);

/// Frees the slot before waking the waiters, also when the job panics.
struct Landing {
    slot: Flight,
    _done: watch::Sender<()>,
}

impl Drop for Landing {
    fn drop(&mut self) {
        *lock(&self.slot.0) = None;
    }
}

impl Flight {
    /// Starts `job` in its own task unless one is running. `job` is built under
    /// the lock and returns `None` when there is nothing to do.
    pub fn launch<F>(&self, job: impl FnOnce() -> Option<F>)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let mut slot = lock(&self.0);
        if slot.is_some() {
            return;
        }
        let Some(job) = job() else { return };
        let (done, seen) = watch::channel(());
        *slot = Some(seen);
        let landing = Landing { slot: self.clone(), _done: done };
        tokio::spawn(async move {
            let _landing = landing;
            job.await;
        });
    }

    /// Resolves when the run in flight is over, at once when there is none.
    pub async fn settled(&self) {
        let seen = lock(&self.0).clone();
        if let Some(mut seen) = seen {
            // Nothing is ever sent: the sender going away is the end.
            while seen.changed().await.is_ok() {}
        }
    }
}
