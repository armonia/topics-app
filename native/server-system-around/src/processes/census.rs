//! `whatIsStillWorking`: who is at work now. The turns, the cards and the broker
//! belong to other crates; whoever owns them puts a [`Census`] in the registry.
//! Without one the answer is unknown, never "nobody".

use std::sync::Arc;

/// The two readings the timers need.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Working {
    /// A turn is in flight (`working`).
    pub working: bool,
    /// Something is computing: a turn parked on a question is not (`workingBusy`).
    pub working_busy: bool,
}

pub trait WorkCensus: Send + Sync {
    fn still_working(&self) -> Result<Working, String>;
}

/// The registry's key for whoever counts.
pub struct Census(pub Arc<dyn WorkCensus>);
