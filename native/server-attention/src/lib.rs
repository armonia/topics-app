//! Who is told what, when, and only once; mail in and out. The port of the
//! "attention" entry of `openspec/changes/server-on-rust/ownership.json`.
//!
//! Nothing here runs until whoever owns the server calls it.

#[path = "../../turn-host/src/outbound_client.rs"]
mod outbound_client;
pub mod api;
pub mod ports;

pub mod attention;
pub mod inbox;
pub mod inprocess;
pub mod local_waits;
pub mod notices;
pub mod notify;
pub mod post;
pub mod wiring;
