//! Branches: what may be deleted, and what a checkout still holds.

mod base;
mod custody;
pub mod driver;
mod head_status;
mod inventory;
mod own_commits;
mod status;

pub use base::*;
pub use custody::{custody_ref_name, guard_branch_delete, worktree_has_uncommitted, BranchCustody, CUSTODY_REF_PREFIX};
pub use head_status::{head_holds_commits_off_branch, head_status_of_checkout, HeadStatusRow};
pub use inventory::{branch_inventory, CardBranch};
pub(crate) use inventory::in_lanes;
pub use own_commits::{
    commit_is_in, count_own_commits, delivery_pointer, exclude_stdin, list_own_commits, other_local_branches, resolve_main_ref, DeliveryPointer,
    OwnCommitsOptions, INTEGRATION_BRANCH_PREFIX,
};
pub use status::{
    branch_content_is_on_main, branch_content_was_on_main, branch_exists_in_repo, branch_status_from_repo, change_undone_on, commit_is_ancestor,
    commit_status_from_repo, count_commits_ahead, filter_unique_source_files, publish_main_disabled, published_main_ref, resolve_commit,
    some_hunk_undone_on, worktree_diff_stat, CommitStatus, WorktreeDiffStat,
};
