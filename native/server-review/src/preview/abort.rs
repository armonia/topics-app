//! `AbortSignal`, and the work an abort sets in motion.

use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard};

use tokio::sync::watch;

type Listener = Box<dyn FnOnce() + Send>;

#[derive(Default)]
struct State {
    aborted: bool,
    next_id: u64,
    listeners: Vec<(u64, Listener)>,
    /// One per started work; the channel closes when the work ends.
    works: Vec<watch::Receiver<()>>,
}

#[derive(Clone, Default)]
pub struct AbortSignal(Arc<Mutex<State>>);

impl AbortSignal {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn is_aborted(&self) -> bool {
        self.state().aborted
    }

    /// Runs the listeners before it returns, as `AbortController.abort()`.
    pub fn abort(&self) {
        let listeners = {
            let mut state = self.state();
            state.aborted = true;
            std::mem::take(&mut state.listeners)
        };
        for (_, listener) in listeners {
            listener();
        }
    }

    /// Called at once when already aborted. The id is for [`Self::off`].
    pub fn on_abort(&self, listener: impl FnOnce() + Send + 'static) -> u64 {
        let mut state = self.state();
        state.next_id += 1;
        let id = state.next_id;
        if state.aborted {
            drop(state);
            listener();
        } else {
            state.listeners.push((id, Box::new(listener)));
        }
        id
    }

    pub fn off(&self, id: u64) {
        self.state().listeners.retain(|(known, _)| *known != id);
    }

    /// Starts `work` at the abort. Needs a running tokio runtime when called.
    pub(super) fn work_on_abort(&self, work: impl Future<Output = ()> + Send + 'static) -> u64 {
        let runtime = tokio::runtime::Handle::current();
        // Weak: a signal that is never aborted must not keep itself alive.
        let state = Arc::downgrade(&self.0);
        self.on_abort(move || {
            let (running, done) = watch::channel(());
            if let Some(state) = state.upgrade() {
                state.lock().unwrap_or_else(|e| e.into_inner()).works.push(done);
            }
            runtime.spawn(async move {
                work.await;
                drop(running);
            });
        })
    }

    /// Waits for every work of the abort, those started meanwhile included.
    pub(super) async fn settled(&self) {
        let mut seen = 0;
        loop {
            let batch: Vec<_> = self.state().works.iter().skip(seen).cloned().collect();
            if batch.is_empty() {
                return;
            }
            seen += batch.len();
            for mut work in batch {
                while work.changed().await.is_ok() {}
            }
        }
    }
}
