//! `setTimeout` for the state of the hub: the callback runs with it locked, and
//! a `cancel` made under that lock is final.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use super::{PaneHub, State};
use crate::cdp::lock;

pub struct Timer {
    live: Arc<AtomicBool>,
    task: tokio::task::AbortHandle,
}

impl Timer {
    pub fn cancel(self) {
        self.live.store(false, Ordering::SeqCst);
        self.task.abort();
    }
}

pub(super) fn after(hub: &Arc<PaneHub>, delay: Duration, run: impl FnOnce(&PaneHub, &mut State) + Send + 'static) -> Timer {
    let live = Arc::new(AtomicBool::new(true));
    let (alive, hub) = (live.clone(), Arc::downgrade(hub));
    // The deadline counts from the call, not from the first poll of the task.
    let sleep = tokio::time::sleep(delay);
    let task = tokio::spawn(async move {
        sleep.await;
        let Some(hub) = hub.upgrade() else { return };
        let mut state = lock(&hub.state);
        if alive.load(Ordering::SeqCst) {
            run(&hub, &mut state);
        }
    });
    Timer { live, task: task.abort_handle() }
}
