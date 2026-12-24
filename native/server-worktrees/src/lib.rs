//! Worktrees of the Topics server: creation, state and cleanup, ported from Bun.
//!
//! [`api`] is what other crates call, [`ports`] what this crate needs from them.
//! Git goes through `topics_server_files::exec`.

pub mod api;
pub mod ports;

pub mod branches;
pub mod cleanup;
pub mod git;
pub mod lifecycle;
