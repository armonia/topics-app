//! Other computers, processes and memory (the "nodes" entry of
//! `openspec/changes/server-on-rust/ownership.json`). Nothing here is switched
//! on: the integrator wires [`ports`] and calls [`api`].

#[path = "../../turn-host/src/connect_ceiling.rs"]
mod connect_ceiling;
/// Which process a pid is: the one answer of the turn host and of the server.
#[path = "../../turn-host/src/chat_procs.rs"]
#[allow(dead_code)]
mod chat_procs;
/// Who a stop may signal: the one rule of the turn host and of the server.
#[cfg(unix)]
#[path = "../../turn-host/src/forced_stop.rs"]
#[allow(dead_code)]
mod forced_stop;
pub mod api;
pub mod commands;
pub mod machine;
pub mod nodes;
pub mod ports;
pub mod primary;
pub mod processes;
pub mod wiring;
