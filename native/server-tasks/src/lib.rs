//! Cards of the board, their states and rules (the "tasks" entry of
//! `openspec/changes/server-on-rust/ownership.json`).
//!
//! Public surface: [`api`]. What this crate needs from other parts of the
//! server: [`ports`].

pub mod api;
pub mod ports;
mod service;

pub use api::*;
pub use topics_server_core::rusqlite;
