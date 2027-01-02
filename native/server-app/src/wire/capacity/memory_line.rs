//! The `[memsig]` line of the log, one a minute even with nothing to do: what the
//! memory thresholds are measured on, and what was true before a stall.

use std::sync::Arc;

use topics_server_core::js;
use topics_server_fleet::nodes::mem_signal::{format_memory_signal_line, MemSignal, SignalLine};
use topics_server_metering::machine::governor::freezable_runs;
use topics_server_prompt::memory_gate::memory_owners_log_field;
use topics_server_shared::server::swap_freeze_hold::SwapFreezeHold;

use super::Owners;
use crate::App;

const EVERY_MS: i64 = 60_000;

/// Whether a minute went by since the last line; the first beat speaks.
pub(super) fn due(said: &mut Option<i64>, now: i64) -> bool {
    let due = said.is_none_or(|at| now - at >= EVERY_MS);
    if due {
        *said = Some(now);
    }
    due
}

pub(super) fn line(app: &Arc<App>, signal: &MemSignal, running: Option<usize>) -> String {
    let runs = freezable_runs();
    let heaviest_kb = runs.iter().filter_map(|run| run.tree_kb).fold(0.0, f64::max);
    let frozen = app.services.find::<SwapFreezeHold>().map(|hold| hold.swap_freeze_views()).unwrap_or_default();
    let owners = app.services.find::<Owners>().map(|owners| owners.latest(app)).unwrap_or_default();
    let count = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
    let line = SignalLine {
        at: js::now_ms(),
        held: signal.held(),
        swap: signal.swap(),
        latest: signal.samples().pop(),
        in_flight: count(running.unwrap_or(0)),
        check_runs: count(runs.len()),
        heaviest_check_gb: (heaviest_kb > 0.0).then(|| heaviest_kb * 1024.0 / 1e9),
        frozen_trees: Some(count(frozen.len())),
        frozen_gb: Some(frozen.iter().filter_map(|view| view["footprintGB"].as_f64()).sum()),
    };
    format_memory_signal_line(&line, &memory_owners_log_field(&owners))
}

#[cfg(test)]
mod tests {
    use topics_server_fleet::nodes::mem_signal::MemSample;

    use super::*;

    /// @covers KANBAN-75
    #[test]
    fn one_line_a_minute() {
        let mut said = None;
        let spoke: Vec<bool> = [0, 10_000, 59_999, 60_000, 70_000, 130_000].iter().map(|now| due(&mut said, *now)).collect();
        assert_eq!(spoke, [true, false, false, true, false, true]);
    }

    /// @covers KANBAN-75
    #[tokio::test(flavor = "multi_thread")]
    async fn the_line_says_the_memory_of_the_last_sample() {
        let app = crate::wire::nodes::test_app("memory-line");
        let signal = MemSignal::new(true, None, None);
        signal.sample(|| async { Some(MemSample { avail_gb: Some(7.5), swap_used_mb: Some(1000.0), swap_total_mb: Some(4000.0), load1: Some(2.0), ..Default::default() }) }).await;
        let line = line(&app, &signal, Some(3));
        for part in ["[memsig] avail=7.5", "swapUsedGB=1.0", "swapTotalGB=4.0", "load1=2.0", "inFlight=3", "frozen=0", "altri="] {
            assert!(line.contains(part), "{part} in {line}");
        }
    }
}
