//! Lifecycle of a worktree: names, owner, making, removing, moving.

mod discard;
pub mod driver;
mod ledger;
mod manager;
mod naming;
mod owner;
mod ready;
mod register;
mod relocate;
mod settings;

pub use discard::{
    discard_scratch, drop_registrations_of, ensure_scratch_dir, is_scratch_checkout, scratch_dir, scratch_id, sweep_scratch, worktree_repo_of,
    ASIDE_MARK, SCRATCH_FOLDER, SCRATCH_KINDS, SWEPT_KINDS,
};
pub use ledger::*;
pub use manager::{classify_worktree_source, CreateInput, DeleteOptions, LifecycleError, Manager, WorktreeOrigin};
pub use naming::{generate_worktree_name, is_valid_worktree_name};
pub use owner::*;
pub use ready::*;
pub use register::{forget_worktree, placement_for, register_worktree};
pub use relocate::{check_relocation, run_relocation, RelocatePorts};
pub use settings::*;
