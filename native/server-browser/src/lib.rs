//! Browser pane engine (slice S10): Chromium driven over CDP.
//!
//! [`BrowserEngine`] is the seam the route and tool layer calls; everything
//! behind it (launch, protocol, frames, snapshots, orphan cleanup) lives here.

pub mod engine;

pub use engine::*;
