//! The conflict step (KANBAN-RECON-07): one place for what happens to a delivery
//! that does not merge into main, whichever door found it.

pub mod git;
pub mod log;
pub mod step;
#[cfg(test)]
mod tests;

pub use log::{
    conflict_instructions, redone_branch, without_redone_branches, Instructions,
    MAX_CONFLICT_ROUNDS,
};
pub use step::{ConflictPlan, ConflictStep, SendBack};
