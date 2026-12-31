//! Other computers, processes and memory (the "nodes" entry of
//! `openspec/changes/server-on-rust/ownership.json`). Nothing here is switched
//! on: the integrator wires [`ports`] and calls [`api`].

#[path = "../../turn-host/src/connect_ceiling.rs"]
mod connect_ceiling;
pub mod api;
pub mod commands;
pub mod machine;
pub mod nodes;
pub mod ports;
pub mod primary;
pub mod processes;
pub mod wiring;
