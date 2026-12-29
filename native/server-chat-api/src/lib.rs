//! The chat routes of the Rust server (`chat-routes` in the ownership list).
//!
//! What another crate may use is in [`api`]; what this crate needs from the
//! other cards is in [`ports`].

pub mod api;
pub mod ports;
pub mod markers;
pub mod policy;
pub mod session_status;
pub mod intake;
pub mod topics;
pub mod stream;
pub mod approvals;
pub mod deletion;
pub mod terminal;
pub mod sessions;
