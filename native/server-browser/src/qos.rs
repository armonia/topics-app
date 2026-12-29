//! `lib/browser-qos.ts`: the shared Chromium runs in the background band while
//! only agents use it. One person is enough to bring it back, because there is one
//! browser. `nice` cannot be undone on macOS, the QoS band can, so it is toggled,
//! and only when the verdict moves.

use std::sync::{Arc, Mutex};

pub type Apply = Arc<dyn Fn(i64, bool) + Send + Sync>;

/// Says nothing about who: the engine asks its hook for that.
pub struct QosGovernor {
    apply: Apply,
    /// What the browser is set to now; `None` = unknown. Held while it is applied,
    /// so two verdicts never race on one process tree.
    band: Arc<Mutex<Option<bool>>>,
}

impl QosGovernor {
    pub fn new(apply: Apply) -> Self {
        Self { apply, band: Arc::default() }
    }

    /// `pid` `None` leaves the band unknown, so the next event tries again. Returns
    /// whether a toggle was started.
    pub fn refresh(&self, wanted: bool, pid: Option<i64>) -> bool {
        let mut band = self.band.lock().unwrap_or_else(|p| p.into_inner());
        if *band == Some(wanted) {
            return false;
        }
        let Some(pid) = pid else {
            *band = None;
            return false;
        };
        *band = Some(wanted);
        println!("[browser] Chromium QoS: {} (pid {pid})", if wanted { "background" } else { "foreground" });
        (self.apply)(pid, wanted);
        true
    }

    /// The process the band belonged to is gone: decide from scratch next time.
    pub fn reset(&self) {
        *self.band.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `browser-qos.test.ts`: one toggle per transition, none without a process.
    #[test]
    fn the_band_moves_only_when_the_verdict_does_and_a_new_process_is_asked_again() {
        let applied: Arc<Mutex<Vec<(i64, bool)>>> = Arc::default();
        let log = applied.clone();
        let governor = QosGovernor::new(Arc::new(move |pid, on| log.lock().unwrap().push((pid, on))));
        assert!(!governor.refresh(true, None), "no process yet");
        assert!(governor.refresh(true, Some(7)));
        assert!(!governor.refresh(true, Some(7)));
        assert!(governor.refresh(false, Some(7)));
        governor.reset();
        assert!(governor.refresh(false, Some(9)));
        assert_eq!(*applied.lock().unwrap(), [(7, true), (7, false), (9, false)]);
    }
}
