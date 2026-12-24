//! What an agent is told before its turn (the "context" area of the Rust port).
//!
//! [`api`] is the public surface; [`ports`] lists what this crate needs from
//! files owned by other areas, and the integrator connects.

pub mod agents;
pub mod api;
pub mod context;
pub mod jsx;
pub mod memory_gate;
pub mod ports;
pub mod service;
pub mod thread;

pub use api::*;
