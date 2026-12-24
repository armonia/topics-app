//! The heavy checks waiting for a place, as the board shows them.

use serde::Serialize;

use super::num;
use crate::ports::CheckRun;

const MB_PER_GB: f64 = 1024.0;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckQueueSnapshot {
    /// Checks waiting for a slot, or for memory before their process exists.
    pub waiting: usize,
    pub running: usize,
    /// What the waiting ones would take, from the measured peak of their card.
    #[serde(rename = "waitingMemMB")]
    pub waiting_mem_mb: f64,
}

/// `peak_gb` is a card's measured peak. `held` are the checks the memory gate
/// keeps back: with no process yet they are not among the runs.
pub fn check_queue_snapshot(peak_gb: impl Fn(&str) -> Option<f64>, runs: &[CheckRun], held: &[Option<String>]) -> CheckQueueSnapshot {
    let queued: Vec<Option<&str>> =
        runs.iter().filter(|r| r.queued).map(|r| r.task_id.as_deref()).chain(held.iter().map(|id| id.as_deref())).collect();
    let mem = queued.iter().fold(0.0, |sum, id| sum + id.filter(|id| !id.is_empty()).and_then(&peak_gb).unwrap_or(0.0) * MB_PER_GB);
    CheckQueueSnapshot { waiting: queued.len(), running: runs.iter().filter(|r| !r.queued).count(), waiting_mem_mb: num::round(mem) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(task: Option<&str>, queued: bool) -> CheckRun {
        CheckRun { task_id: task.map(str::to_string), queued }
    }

    #[test]
    fn the_queue_counts_waiting_checks_and_the_peaks_of_their_cards() {
        let runs = [run(Some("t1"), true), run(Some("t2"), false), run(None, true)];
        let snap = check_queue_snapshot(|id| (id == "t1").then_some(1.5), &runs, &[]);
        assert_eq!(snap, CheckQueueSnapshot { waiting: 2, running: 1, waiting_mem_mb: 1536.0 });
    }

    #[test]
    fn a_check_held_by_the_memory_gate_is_in_the_queue() {
        let snap = check_queue_snapshot(|id| (id == "t3").then_some(3.0), &[], &[Some("t3".into()), None]);
        assert_eq!(snap, CheckQueueSnapshot { waiting: 2, running: 0, waiting_mem_mb: 3072.0 });
    }
}
