//! Time a turn spends waiting for a person, kept apart from its latency
//! (`server/lib/human-wait.ts`).

use std::collections::HashMap;

#[derive(Default)]
pub struct HumanWaitLedger {
    open: HashMap<String, i64>,
    total: i64,
}

impl HumanWaitLedger {
    pub fn new() -> Self {
        Self::default()
    }

    /// A wait already open keeps its first start.
    pub fn open(&mut self, tool_call_id: &str, at: i64) {
        self.open.entry(tool_call_id.to_string()).or_insert(at);
    }

    pub fn close(&mut self, tool_call_id: &str, at: i64) {
        if let Some(started) = self.open.remove(tool_call_id) {
            // A clock that runs backwards adds nothing.
            self.total = self.total.saturating_add(at.saturating_sub(started).max(0));
        }
    }

    pub fn close_all(&mut self, at: i64) {
        for (_, started) in self.open.drain() {
            self.total = self.total.saturating_add(at.saturating_sub(started).max(0));
        }
    }

    pub fn total_ms(&self) -> i64 {
        self.total
    }

    pub fn is_waiting(&self) -> bool {
        !self.open.is_empty()
    }
}
