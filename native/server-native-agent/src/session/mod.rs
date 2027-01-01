//! The provider and turns that live outside the server process: each turn runs
//! in the turn host (`native/turn-host`) under the AI broker, and its journal
//! is what this side reads.

pub mod detached;
pub mod host_binary;
pub mod journal;
mod opening;
pub mod provider;
pub mod spec;

pub use detached::{Detached, DetachedTurnResult, TurnError};
pub use provider::{compact_session_now, CompactNow, NativeProvider, ProviderConfig};
