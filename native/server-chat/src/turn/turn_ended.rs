//! `lib/turn-ended.ts`: the one signal that the turn of a session is over.

use std::collections::BTreeMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Mutex};

type Listener = Arc<dyn Fn(&str) + Send + Sync>;

/// Clones share the listeners.
#[derive(Clone, Default)]
pub struct TurnEnded {
    listeners: Arc<Mutex<(u64, BTreeMap<u64, Listener>)>>,
}

impl TurnEnded {
    /// Returns the handle to pass to [`TurnEnded::unsubscribe`].
    pub fn on_turn_ended(&self, listener: impl Fn(&str) + Send + Sync + 'static) -> u64 {
        let mut state = super::lock(&self.listeners);
        state.0 += 1;
        let id = state.0;
        state.1.insert(id, Arc::new(listener));
        id
    }

    pub fn unsubscribe(&self, id: u64) {
        super::lock(&self.listeners).1.remove(&id);
    }

    /// Listeners run in the order they subscribed; one that fails does not
    /// stop the others.
    pub fn announce(&self, session_key: &str) {
        // Bun iterates a live set: a listener added during the walk is heard too.
        let mut last = 0;
        loop {
            let next = super::lock(&self.listeners).1.range(last + 1..).next().map(|(id, l)| (*id, l.clone()));
            let Some((id, listener)) = next else { break };
            last = id;
            if catch_unwind(AssertUnwindSafe(|| listener(session_key))).is_err() {
                eprintln!("[turn-ended] a listener failed for {session_key}");
            }
        }
    }

    pub fn listener_count(&self) -> usize {
        super::lock(&self.listeners).1.len()
    }
}
