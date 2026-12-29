//! See `api::primary`. The port of `server/lib/primary-*.ts`.
//!
//! The one table written here is `primary_state` ([`OWNED_TABLES`]).

// The boxed callbacks of the `*Deps` structs.
#![allow(clippy::type_complexity)]

pub mod boot_hold;
pub mod claim;
pub mod clocks;
pub mod fence;
pub mod fsx;
pub mod holder;
pub mod instance_files;
pub mod lease;
pub mod lease_claim;
pub mod markers;
pub mod replaced;
pub mod replica;
pub mod role;
pub mod store;
pub mod switch;
pub mod switch_files;
pub mod switch_run;
pub mod transport;
pub mod wiring;
pub mod write_freeze;

pub const OWNED_TABLES: &[&str] = &["primary_state"];
