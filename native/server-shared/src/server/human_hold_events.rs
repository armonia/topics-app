//! `server/lib/human-hold-events.ts`: «this session started, or stopped,
//! waiting for a person».

use std::collections::HashMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::Serialize;

use crate::ports::Clock;

/// "held" or "released".
pub type HumanHoldPhase = &'static str;

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HumanHoldChange {
    pub session_key: String,
    pub phase: HumanHoldPhase,
    /// "ask" or "permission".
    pub source: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

type Listener = Arc<dyn Fn(&HumanHoldChange) + Send + Sync>;

#[derive(Default)]
struct State {
    listeners: Vec<(u64, Listener)>,
    next: u64,
    last_released_at: HashMap<String, i64>,
}

pub struct HumanHoldEvents {
    clock: Arc<dyn Clock>,
    state: Mutex<State>,
}

impl HumanHoldEvents {
    pub fn new(clock: Arc<dyn Clock>) -> Self {
        Self { clock, state: Mutex::default() }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// The last moment this session stopped waiting for a person.
    pub fn human_hold_released_at(&self, session_key: &str) -> Option<i64> {
        self.state().last_released_at.get(session_key).copied()
    }

    /// Returns the id to pass to [`Self::unsubscribe`].
    pub fn on_human_hold_change(&self, listener: impl Fn(&HumanHoldChange) + Send + Sync + 'static) -> u64 {
        let mut state = self.state();
        state.next += 1;
        let id = state.next;
        state.listeners.push((id, Arc::new(listener)));
        id
    }

    pub fn unsubscribe(&self, id: u64) {
        self.state().listeners.retain(|(n, _)| *n != id);
    }

    /// A listener that panics does not stop the others.
    pub fn emit_human_hold_change(&self, change: &HumanHoldChange) {
        let listeners: Vec<Listener> = {
            let mut state = self.state();
            if change.phase == "released" {
                let now = self.clock.now_ms();
                state.last_released_at.insert(change.session_key.clone(), now);
            }
            state.listeners.iter().map(|(_, l)| l.clone()).collect()
        };
        for listener in listeners {
            let _ = catch_unwind(AssertUnwindSafe(|| listener(change)));
        }
    }
}
