//! Lifecycle of a worktree: created, made ready, registered, moved, deleted.

mod cap;
mod cargo_ceiling;
pub mod driver;
mod error;
mod for_agent;
mod manager;
mod naming;
mod owner;
mod platform;
mod provision;
mod queue;
mod ready;
mod register_door;
mod relocate;
mod root_setting;
mod settings;
mod store;

pub use cap::*;
pub use cargo_ceiling::*;
pub use error::WorktreeError;
pub use for_agent::*;
pub use manager::*;
pub(crate) use naming::random;
pub use naming::{generate_worktree_name, is_valid_worktree_name};
pub use owner::*;
pub use platform::{removal_means_alive, worktree_git_args};
pub use provision::*;
pub use ready::*;
pub use register_door::head_branch;
pub use relocate::*;
pub use root_setting::*;
pub use settings::*;
pub use store::{NewWorktree, WorktreePatch, WorktreeStore};
