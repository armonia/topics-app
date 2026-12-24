//! Cleanup: what may be removed, and in which order it is made safe first.

mod decide;
pub mod driver;
mod junk;
mod residue;
mod sweep;

pub use decide::*;
pub use junk::{is_worktree_junk, real_dirt_paths};
pub use residue::{commit_residue_with, commit_worktree_residue, Residue, RESIDUE_BODY, RESIDUE_SUBJECT};
pub use sweep::{registered_lately, sweep_worktrees, SweepSummary};
