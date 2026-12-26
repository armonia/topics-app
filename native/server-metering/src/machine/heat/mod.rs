//! Topics keeps the computer usable by itself (`server/services/machine-heat.ts`).
//!
//! One reading of the machine and one ladder of remedies, mildest first:
//! compiles move to the efficiency cores, new cards wait, self-started turns
//! wait, work that can resume is paused (hobby projects first). Nothing here
//! kills, and a person's message is never asked anything.

pub mod jobs;
pub mod ladder;
mod service;
#[cfg(test)]
mod tests;

pub use jobs::{HeatKind, HeatProcess, PausableJob};
pub use ladder::HeatSample;
pub use service::{HeatHost, HeatJobRef, HeatSnapshot, MachineHeat, PausedJob};
