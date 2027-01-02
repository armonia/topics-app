//! Claude Code as the Topics server drives it, without a transport.
//!
//! [`api`] is what the rest of the server sees. [`ports`] is what this crate
//! needs from parts of the server that belong to other slices.

#[path = "../../turn-host/src/outbound_client.rs"]
mod outbound_client;
pub mod api;
pub mod bridge;
pub mod engine;
pub mod ports;
pub mod provider;
pub mod session;
pub mod turn;
