//! `server/lib/swap-freeze-hold.ts`: the one freezer of the process, and what
//! everybody else asks it.

use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::Value;

/// The swap freezer (a service owned elsewhere). `Err` is what it threw.
pub trait FreezerFacade: Send + Sync {
    fn views(&self) -> Result<Vec<Value>, String>;
    fn frozen_count(&self) -> Result<f64, String>;
    fn is_hold(&self, session_key: &str) -> Result<bool, String>;
    fn frozen_ms_since(&self, session_key: &str, since: f64) -> Result<f64, String>;
    /// Returns when the trees of the session run again.
    fn release(&self, session_key: &str) -> Result<(), String>;
}

type Broadcast = Arc<dyn Fn(Vec<Value>) -> Result<(), String> + Send + Sync>;

#[derive(Default)]
struct State {
    active: Option<Arc<dyn FreezerFacade>>,
    injected: Vec<Value>,
    broadcast: Option<Broadcast>,
}

#[derive(Default)]
pub struct SwapFreezeHold {
    state: Mutex<State>,
}

impl SwapFreezeHold {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn active(&self) -> Option<Arc<dyn FreezerFacade>> {
        self.state().active.clone()
    }

    pub fn set_active_swap_freezer(&self, freezer: Option<Arc<dyn FreezerFacade>>) {
        self.state().active = freezer;
    }

    pub fn swap_frozen_count(&self) -> f64 {
        self.active().and_then(|a| a.frozen_count().ok()).unwrap_or(0.0)
    }

    pub fn is_swap_freeze_hold(&self, session_key: &str) -> bool {
        self.active().and_then(|a| a.is_hold(session_key).ok()).unwrap_or(false)
    }

    pub fn swap_frozen_ms_since(&self, session_key: &str, since: f64) -> f64 {
        self.active().and_then(|a| a.frozen_ms_since(session_key, since).ok()).unwrap_or(0.0)
    }

    /// A thaw that fails must not stop a kill.
    pub fn release_swap_freeze(&self, session_key: &str) {
        if let Some(active) = self.active() {
            let _ = active.release(session_key);
        }
    }

    /// The real freezes plus what a test route injected.
    pub fn swap_freeze_views(&self) -> Vec<Value> {
        let mut live = self.active().and_then(|a| a.views().ok()).unwrap_or_default();
        live.extend(self.state().injected.iter().cloned());
        live
    }

    pub fn set_swap_freeze_broadcast(&self, broadcast: Option<Broadcast>) {
        self.state().broadcast = broadcast;
    }

    pub fn announce_swap_freeze(&self) {
        let broadcast = self.state().broadcast.clone();
        if let Some(broadcast) = broadcast {
            let _ = broadcast(self.swap_freeze_views());
        }
    }

    pub fn set_injected_swap_freeze_views(&self, views: Vec<Value>) {
        self.state().injected = views;
        self.announce_swap_freeze();
    }
}
