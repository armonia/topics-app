//! Git facts: conflicts, registration of a checkout, porcelain, counts, dates;
//! diffs, commit messages, the live status, the guard of the live checkout and
//! the checkpoints of a turn with their restore.

mod checkpoints;
mod commit_message;
mod diff_stat;
pub mod driver;
mod identity;
mod live_checkout;
mod porcelain;
mod restore;
mod root;
mod status_cache;
mod text;
mod watcher;

pub use checkpoints::{
    capture_turn_checkpoint, checkpoint_git, drop_turn_checkpoints, is_git_repo, list_restore_points, list_turn_checkpoints,
    prune_turn_checkpoints, session_ref_slug, with_worktree_index, CheckpointKind, TurnCheckpoint, CHECKPOINT_GIT_TIMEOUT,
    CHECKPOINT_REF_ROOT, KEEP_PER_SESSION,
};
pub use commit_message::*;
pub use diff_stat::*;
pub use identity::{repo_identity, RepoIdentity};
pub use live_checkout::*;
pub use porcelain::*;
pub use restore::*;
pub use root::{is_conflicted, is_own_git_root, worktree_has_no_git, worktree_registration_lost};
pub use status_cache::StatusCache;
pub use text::{batch_edit_unified_diff, git_relative_date};
pub use watcher::*;
