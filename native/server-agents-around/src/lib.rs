//! Sub-agents, provider blocks, deferred commands, live terminals and system
//! skills: the files of the `agents-around` entry in the port ownership list.
//! Nothing here is wired: the crate is a library, off until someone calls it.

pub mod agents;
pub mod api;
pub mod machine;
pub mod ports;
pub mod services;
pub mod terminals;
