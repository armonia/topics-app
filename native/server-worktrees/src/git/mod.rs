//! Git facts: conflicts, registration of a checkout, porcelain, counts, dates.

pub mod driver;
mod porcelain;
mod root;
mod text;

pub use porcelain::*;
pub use root::{is_conflicted, is_own_git_root, worktree_has_no_git, worktree_registration_lost};
pub use text::{batch_edit_unified_diff, git_relative_date};
