//! Browser pane engine (slice S10): Chromium driven over CDP.
//!
//! [`BrowserEngine`] is the seam the route and tool layer calls; everything
//! behind it (launch, protocol, frames, snapshots, orphan cleanup) lives here.

pub mod cdp;
pub mod context;
pub mod engine;
mod expression;
pub mod keys;
pub mod launch;
pub mod nav;
pub mod page;
pub mod remote_pc;
pub mod service;
pub mod sidecar;
pub mod slice;
pub mod socket;
pub mod state;
pub mod sweep;
pub mod viewport;

pub use engine::*;
pub use service::{ChromiumEngine, EngineConfig, EngineHooks};
