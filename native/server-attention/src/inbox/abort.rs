//! `AbortController` / `AbortSignal`.

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::watch;

#[derive(Clone)]
pub struct Abort(Arc<watch::Sender<bool>>);

impl Default for Abort {
    fn default() -> Self {
        Self(Arc::new(watch::channel(false).0))
    }
}

impl Abort {
    pub fn abort(&self) {
        self.0.send_replace(true);
    }

    pub fn aborted(&self) -> bool {
        *self.0.borrow()
    }

    pub async fn wait(&self) {
        let _ = self.0.subscribe().wait_for(|v| *v).await;
    }

    /// Sleeps, or returns at once when aborted.
    pub async fn sleep(&self, ms: u64) {
        tokio::select! {
            () = self.wait() => {}
            () = tokio::time::sleep(Duration::from_millis(ms)) => {}
        }
    }
}
