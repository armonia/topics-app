//! Cleanup: what may be removed, and in which order it is made safe first.

mod decide;
pub mod driver;
mod junk;
mod own_ignored;
mod plan;
mod residue;
mod root_plan;
mod sweep;

pub use decide::*;
pub use junk::{is_worktree_junk, real_dirt_paths};
pub use own_ignored::{
    find_own_ignored_file, first_own_ignored, ignored_paths, is_disposable_ignored, is_precious, own_ignored_at, OwnIgnored,
};
pub use plan::{preview_plan, DryRun, PlanPorts};
pub use root_plan::*;
pub use residue::{commit_residue_with, commit_worktree_residue, Residue, RESIDUE_BODY, RESIDUE_SUBJECT};
pub use sweep::{registered_lately, sweep_worktrees, SweepSummary};
