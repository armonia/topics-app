//! Foreign functions used by the reconcile part: `services/stuck-card.ts`
//! (owned by the tasks slice). The attempt store is in `ports_resume.rs`.

use serde_json::Value;

use crate::ports::PortResult;

/// What the stuck-card sweep asks the dispatcher back.
pub struct StuckCallbacks<'a> {
    /// A live turn, a queued resume, a retry or a grace window owns the card.
    pub busy: &'a dyn Fn(&str) -> bool,
    /// Live cards counted on a machine.
    pub load_of: &'a dyn Fn(&str) -> u32,
    /// `(taskId, skipMachineId, note)`: back to the queue; `false` = it did not work.
    pub requeue: &'a dyn Fn(&str, Option<&str>, &str) -> bool,
}

pub trait ReconcilePorts: Send + Sync {
    /// `sweepStuckCards({ nowMs, machines, svc, ... })`: rows `{ id, requeued }`.
    /// `input` is `{ nowMs, machines }`.
    fn reconcile_sweep_stuck_cards(&self, input: Value, callbacks: StuckCallbacks<'_>) -> PortResult<Vec<Value>>;
    /// `STUCK_SKIP_MS`.
    fn reconcile_stuck_skip_ms(&self) -> i64 {
        6 * 60 * 60_000
    }
}

#[cfg(any(test, feature = "fake"))]
impl ReconcilePorts for crate::fake::Fake {
    fn reconcile_sweep_stuck_cards(&self, _input: Value, _callbacks: StuckCallbacks<'_>) -> PortResult<Vec<Value>> {
        Ok(Vec::new())
    }
}
