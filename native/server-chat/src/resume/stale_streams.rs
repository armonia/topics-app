//! `server/boot/stale-streams.ts`: the pass that rescues silent streams. The
//! timer is armed by whoever wires it, with `stale_tick_ms(STALE_CHECK_MS)`.

use super::resume_sweep_clock::nudge_resume_soon;
use super::stale_stream_sweep::{sweep_stale_streams, SweepOutcome, SweepState};
use crate::ports::StaleHost;

pub const STALE_CHECK_MS: i64 = 30_000;
pub const STALE_TIMEOUT_MS: i64 = 3 * 60 * 1000;

/// One pass. `ledger_follows(session, still_streaming)` keeps the turn ledger on
/// the map; `sweep_checks_lights` is the periodic half of the checks' lights.
pub fn run_stale_pass(
    host: &mut dyn StaleHost,
    state: &mut SweepState,
    mut ledger_follows: impl FnMut(&str, bool),
    sweep_checks_lights: impl FnOnce(),
) -> Vec<(String, SweepOutcome)> {
    let outcomes = sweep_stale_streams(host, state);
    // A cut just happened and its notice promises a resume: do not wait for the tick.
    if outcomes.iter().any(|(_, o)| *o == SweepOutcome::Finalized) {
        nudge_resume_soon();
    }
    for (session, _) in &outcomes {
        ledger_follows(session, host.stream(session).is_some());
    }
    sweep_checks_lights();
    outcomes
}
