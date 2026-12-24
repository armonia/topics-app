//! Overflow to another machine, who a dispatched topic is, and why a card waits.

pub mod board_machine;
pub mod card_rules;
mod dates;
pub mod machines;
pub mod notes;
pub mod pick;
pub mod queue_cards;
pub mod queue_reason;
pub mod queue_reason_text;
#[cfg(test)]
mod tests;
mod text;
pub mod topic_identity;

pub use dates::format_clock;

use crate::ports::{CitedAttachments, NodeCapabilities, TaskModels};

/// The rules of other slices the overflow reads, handed to every method that needs one.
#[derive(Clone, Copy)]
pub struct Overflow<'a> {
    pub models: &'a dyn TaskModels,
    pub nodes: &'a dyn NodeCapabilities,
    pub attachments: &'a dyn CitedAttachments,
    /// `DEFAULT_WORKTREE_DISK_FLOOR_GB` of `shared/worktree-settings.ts` (slice `worktree`).
    pub disk_floor_gb: f64,
}
