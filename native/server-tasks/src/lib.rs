//! Cards of the board, their states and rules (the "tasks" entry of
//! `openspec/changes/server-on-rust/ownership.json`).
//!
//! Public surface: [`api`], [`pure`], [`side`]. What this crate needs from
//! other parts of the server: [`ports`].

pub mod api;
mod asked_at_work;
pub mod bounce_rounds;
pub mod fake;
mod machine_reasons;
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
pub use service::triage::{Choice, Decision, Mode, Modes, Request as TriageRequest, TRIAGE_AUTHOR};
pub use service::owner_request::owner_words_of;
pub use service::ask_once::{is_refused_now, AskedAt, Fault};
pub use service::ask_fields::{ask_patch_errors, ask_patch_errors_once, comment_as_question, comment_ask_refusal_once, delivery_ask_refusal_once, sentence_refusal, short_refusal, store_comment_ask, torn_question_refusal, unclear_ask, write_ask_fields, MAX_ASK_YES_CHARS};
pub use service::status::{Sweep, WaitBranch, WaitSeat};
pub use topics_server_core::rusqlite;
