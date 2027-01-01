//! The "system around" slice of the Rust server: licence, what goes out of the
//! machine, secret custody, integrations and housekeeping.
//!
//! Nothing here is wired: the server keeps asking Bun until it is switched on.

#[path = "../../turn-host/src/outbound_client.rs"]
mod outbound_client;
pub mod api;
pub mod ports;

pub mod housekeeping;
pub mod integrations;
pub mod processes;
pub mod product;
pub mod security;
