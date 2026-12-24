//! Lifecycle of a worktree. Ported so far: names and settings.

pub mod driver;
mod naming;
mod settings;

pub use naming::{generate_worktree_name, is_valid_worktree_name};
pub use settings::*;
