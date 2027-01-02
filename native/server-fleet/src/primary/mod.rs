//! See `api::primary`. The port of `server/lib/primary-*.ts`.
//!
//! The one table written here is `primary_state` ([`OWNED_TABLES`]).

// The boxed callbacks of the `*Deps` structs.
#![allow(clippy::type_complexity)]

pub mod boot_hold;
pub mod claim;
mod claim_lease;
pub mod clocks;
pub mod fence;
pub mod fsx;
pub mod holder;
pub mod instance_files;
pub mod lease;
pub mod markers;
pub mod order;
pub mod replaced;
pub mod replica;
pub mod role;
pub mod run;
pub mod store;
pub mod switch;
pub mod switch_files;
pub mod wiring;

pub const OWNED_TABLES: &[&str] = &["primary_state"];
