//! Free slots, wait reasons, queues and cloud overflow of the board dispatcher,
//! translated from the Bun server (slice "capacity" of `ownership.json`).
//!
//! `api.rs` is the public surface, `ports.rs` what other slices have to provide.

pub mod api;
pub mod capacity;
pub mod js_compat;
pub mod overflow;
pub mod ports;
pub mod queues;
