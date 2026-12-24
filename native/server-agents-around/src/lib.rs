//! Sub-agents, provider blocks, deferred commands, live terminals and system
//! skills: the files of the `agents-around` entry in the port ownership list.
//! A library, off until someone calls it; `subagents` is what the server wires.

pub mod agents;
pub mod api;
pub mod machine;
pub mod ports;
pub mod services;
pub mod shared_ports;
pub mod subagents;
pub mod terminals;
