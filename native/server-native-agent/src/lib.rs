//! Topics' own agent (`server/providers/native` and the native sub-agents),
//! without a transport and without a switch: nothing here runs until a host
//! calls it.
//!
//! [`api`] is what other crates use. [`ports`] is what this crate needs from
//! files other cards translate; the host implements those traits.

pub mod access;
pub mod api;
pub mod engine;
pub mod guard;
pub mod mcp;
pub mod ports;
pub mod session;
pub mod shell;
pub mod subagent;
pub mod tools;
pub mod wiring;
