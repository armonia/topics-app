//! Public surface of the `checks` group.
//!
//! What Bun keeps in module variables (`review-checks-brakes.ts`) lives in one
//! [`Brakes`] per server, shared by every round.

pub use super::brakes::{
    release_decision, server_checks_memory_floor, swap_victim, Brakes, DecisionInput, MemoryFloor, MemoryWaiter, Release, ReleaseDecision, Spent,
    SwapBrake, SwapBrakeDeps, SwapBrakeOutcome, SwapSkip, WaitReason, BOOT_GRACE_MS, LOAD_CEILING_PER_CORE, RELEASE_SPACING_MS,
    SWAP_INTERRUPTS_PER_DELIVERY, SWAP_INTERRUPT_SPACING_MS, SWAP_VICTIM_MIN_GB,
};
pub use super::cancel::Cancel;
pub use super::format::{
    checks_verdict, format_checks_comment, format_checks_thread_summary, format_checks_wait, queue_skips_realign, unmeasured_delegated_to_queue,
    MergeQueue, Verdict, QUEUE_DELEGATED_NOTE,
};
pub use super::gate::{clamp_leg_ms, ChecksGate, ChecksInterrupted, ChecksLane, ChecksLeg, ChecksVerdict, InterruptReason, RunFailure, CHECKS_LEG_MS};
pub use super::lights::{is_checks_hold, sweep_stale_checks_lights};
pub use super::parse::{
    failure_tail, has_touched_tests, is_mac_only_diff, own_review_checks, parse_checks_ci, parse_checks_json, parse_checks_progress, parse_review_checks,
    serialize_review_checks, static_rails_check, touched_tests_check, ChecksCi, ChecksProgress,
};
pub use super::regenerate::{regeneration_prompt_block, EvidenceLimits};
pub use super::review_bounce::{cap_review_bounce, is_held_by_bounce_cap, BounceMove, CapOutcome};
pub use super::runner::{run_review_checks, RoundOpts};
pub use super::stale_note::StaleChecksNoter;
pub use super::stale_stream::{stale_stream_verdict, StaleStream, StaleStreamVerdict};
pub use super::sweep::{order_for_sweep, sort_for_sweep, unmeasured_in_review, ReviewSweep, REMEASURE_COLUMNS};
pub use crate::ports::checks::{CheckRun, ReviewCheck};
