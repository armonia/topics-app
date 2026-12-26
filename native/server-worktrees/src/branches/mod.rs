//! Branches: what may be deleted, what a checkout still holds, what is already on
//! main, and what goes to and comes from origin.

mod base_ref;
mod custody;
pub mod driver;
mod finished;
mod integration;
mod inventory;
mod leftover;
mod merged_pr;
mod node_checkout;
mod node_plant;
mod on_origin;
mod own_commits;
mod projects_check;
mod status;
mod stray;
mod support;
mod work_probe;

pub use base_ref::*;
pub use custody::{custody_ref_name, guard_branch_delete, worktree_has_uncommitted, BranchCustody, CUSTODY_REF_PREFIX};
pub use finished::*;
pub use integration::{integration_branch, landed_ref};
pub use inventory::*;
pub use node_checkout::*;
pub use node_plant::*;
pub use on_origin::*;
pub use own_commits::*;
pub use projects_check::*;
pub use status::*;
pub use stray::*;
pub use work_probe::*;
pub use leftover::{LeftoverBranch, LeftoverDeps, LeftoverMode, LeftoverRepo, LeftoverSweep, MergedByBranch, MergedPrIndex};
pub use merged_pr::{check_merged_pr, difference_note, MergedBranchReader, MergedPrDifference, MergedPrLookup, MergedPrVerdict, MergedPull};
