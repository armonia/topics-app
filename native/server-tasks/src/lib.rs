//! Cards of the board, their states and rules (the "tasks" entry of
//! `openspec/changes/server-on-rust/ownership.json`).
//!
//! Public surface: [`api`], [`pure`], [`side`]. What this crate needs from
//! other parts of the server: [`ports`].

pub mod api;
mod asked_at_work;
pub mod bounce_rounds;
pub mod fake;
mod machine_reason;
#[doc(hidden)]
pub mod parity;
pub mod ports;
pub mod pure;
pub mod reconciler;
pub mod rows;
mod service;
pub mod side;
pub mod step_log;

pub use api::*;
pub use machine_reason::{machine_hot_reason, machine_turns_full_reason};
pub use service::triage::{Choice, Decision, Mode, Modes, Request as TriageRequest, TRIAGE_AUTHOR};
pub use service::owner_request::owner_words_of;
pub use service::status::{Sweep, WaitBranch, WaitSeat};
pub use topics_server_core::rusqlite;
