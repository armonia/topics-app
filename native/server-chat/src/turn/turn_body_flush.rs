//! `lib/turn-body-flush.ts`: the row of a live turn, written now because
//! somebody is about to read it. A registry of the writers of the live turns.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::Value;

use super::js_values::kind;

/// The writer of a live turn, as readers and failure paths reach it.
pub trait TurnWriter: Send + Sync {
    fn flush(&self) -> Result<(), String>;
    /// The row it writes, `None` when it cannot say yet.
    fn row_id(&self) -> Option<String> {
        None
    }
    /// Writes the work still owed and stops.
    fn stop(&self) -> Result<(), String> {
        Ok(())
    }
    /// Merges a patch into a tool of the timeline that has not returned.
    fn patch_tool(&self, _tool_call_id: &str, _patch: &Value) -> Result<(), String> {
        Ok(())
    }
}

#[derive(Default)]
struct Sessions {
    next: u64,
    /// In registration order, per session: a late answer and the next turn may
    /// both be live.
    writers: HashMap<String, Vec<(u64, Arc<dyn TurnWriter>)>>,
}

/// Clones share the registry.
#[derive(Clone, Default)]
pub struct TurnBodyFlushers {
    inner: Arc<Mutex<Sessions>>,
}

/// Takes down the registration it came from, and no other.
#[derive(Debug, Clone)]
pub struct Registration {
    session_key: String,
    id: u64,
}

impl TurnBodyFlushers {
    pub fn register(&self, session_key: &str, writer: Arc<dyn TurnWriter>) -> Registration {
        let mut sessions = super::lock(&self.inner);
        sessions.next += 1;
        let id = sessions.next;
        sessions.writers.entry(session_key.to_string()).or_default().push((id, writer));
        Registration { session_key: session_key.to_string(), id }
    }

    pub fn unregister(&self, registration: &Registration) {
        self.remove(&registration.session_key, registration.id);
    }

    fn remove(&self, session_key: &str, id: u64) {
        let mut sessions = super::lock(&self.inner);
        if let Some(own) = sessions.writers.get_mut(session_key) {
            own.retain(|w| w.0 != id);
            if own.is_empty() {
                sessions.writers.remove(session_key);
            }
        }
    }

    // Writers are called with the registry unlocked: one may come back to it.
    fn of(&self, session_key: &str) -> Vec<(u64, Arc<dyn TurnWriter>)> {
        super::lock(&self.inner).writers.get(session_key).cloned().unwrap_or_default()
    }

    /// A turn closes on a failure: the writer of its row writes what it owes,
    /// stops, and nobody reaches it any more.
    pub fn stop_turn_body_of(&self, row_id: Option<&str>) {
        let Some(row_id) = row_id.filter(|r| !r.is_empty()) else { return };
        let keys: Vec<String> = super::lock(&self.inner).writers.keys().cloned().collect();
        for key in keys {
            for (id, writer) in self.of(&key) {
                if writer.row_id().as_deref() != Some(row_id) {
                    continue;
                }
                // The failure is still written by the caller.
                let _ = writer.stop();
                self.remove(&key, id);
            }
        }
    }

    /// The server is stopping: every live turn writes what it still holds
    /// (`onBeforeDatabaseClose` in Bun). Returns how many writers failed.
    pub fn flush_all(&self) -> usize {
        let keys: Vec<String> = super::lock(&self.inner).writers.keys().cloned().collect();
        keys.iter().flat_map(|key| self.of(key)).filter(|(_, writer)| writer.flush().is_err()).count()
    }

    /// `true` when a live turn answered.
    pub fn flush(&self, session_key: &str) -> bool {
        let own = self.of(session_key);
        !own.is_empty() && own.iter().fold(true, |all, (_, w)| w.flush().is_ok() && all)
    }

    pub fn patch_live_tool(&self, session_key: &str, tool_call_id: &str, patch: &Value) {
        for (_, writer) in self.of(session_key) {
            // The row already has the patch: not a reason to fail the route.
            let _ = writer.patch_tool(tool_call_id, patch);
        }
    }
}

/// Should the patch of a route reach this tool of the timeline? Only until the
/// tool has returned.
pub fn is_open_tool(blocks: &[Value], tool_call_id: &str) -> bool {
    blocks
        .iter()
        .find(|b| kind(b) == "tool" && b.pointer("/toolCall/id").and_then(Value::as_str) == Some(tool_call_id))
        .is_some_and(|b| !matches!(b.pointer("/toolCall/status").and_then(Value::as_str), Some("success" | "error")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Counts(Arc<AtomicUsize>, bool);

    impl TurnWriter for Counts {
        fn flush(&self) -> Result<(), String> {
            self.0.fetch_add(1, Ordering::SeqCst);
            if self.1 {
                Ok(())
            } else {
                Err("locked".into())
            }
        }
    }

    #[test]
    fn a_stop_asks_every_live_turn_to_write() {
        let flushers = TurnBodyFlushers::default();
        let asked = Arc::new(AtomicUsize::new(0));
        flushers.register("a", Arc::new(Counts(asked.clone(), true)));
        flushers.register("a", Arc::new(Counts(asked.clone(), false)));
        flushers.register("b", Arc::new(Counts(asked.clone(), true)));
        assert_eq!((flushers.flush_all(), asked.load(Ordering::SeqCst)), (1, 3));
    }
}
