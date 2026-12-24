//! Browser pane engine (slice S10): Chromium driven over CDP.
//!
//! [`BrowserEngine`] is the seam the route and tool layer calls; everything
//! behind it (launch, protocol, frames, snapshots, orphan cleanup) lives here.

pub mod cdp;
pub mod engine;
pub mod framing;
pub mod keys;
pub mod launch;
pub mod sidecar;
pub mod state;
pub mod sweep;
pub mod viewport;

pub use engine::*;
