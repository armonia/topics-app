//! Branches: what may be deleted, and what a checkout still holds.

mod custody;
pub mod driver;

pub use custody::{custody_ref_name, guard_branch_delete, worktree_has_uncommitted, BranchCustody, CUSTODY_REF_PREFIX};
