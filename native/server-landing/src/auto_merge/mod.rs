//! Merging a card's branch into main: `task-automerge.ts`, its static gates and
//! the land that needs no person (`auto-land.ts`).
//!
//! A clean merge costs nothing and nobody; a conflict goes back to the agent.
//! Nothing here pushes, folds in uncommitted work, or closes a card over code
//! main does not have. Two lands of one repository never overlap ([`queue`]).

mod auto_land;
mod dirt;
mod fallout;
mod foreign;
mod gates;
mod git;
mod land;
mod merge;
mod on_main;
mod origin;
mod patch;
mod places;
mod queue;
mod realign;
mod req_ids;
mod renumber;
mod scripts;
mod service;
mod steps;
mod target;
mod text;
mod types;
mod verdict;
mod words;

#[cfg(test)]
mod tests;

pub(crate) use on_main::WORK_UNCLEAR;
pub use crate::api::{same_commit, touches_server};
pub use auto_land::{Arrival, AutoLandOptions, AutoLandOutcome, AutoLander};
pub use dirt::{amend_with_staged_rewrite, worktree_dirt_probe, worktree_real_dirt};
pub use fallout::{land_fallout, CardStatus, FalloutContext, LandFallout};
pub use gates::run_static_gates;
pub use git::{RunnerGit, SigningRunner};
pub use patch::normalize_patch;
pub use places::{classify_delivery, may_land_alone_by_place, person_place, DeliveryReading, DeliveryTier};
pub use req_ids::{req_id_collisions, SpecText};
pub use scripts::{generated_baseline_script, run_repo_script, ProjectScripts};
pub use service::{MergeLog, MergePorts, TaskAutoMerge};
pub use steps::{green_head, measure_again, CrateSteps};
pub use target::{choose_merge_target, declared_delivery_for, DeclaredTask, MergeTargetChoice};
pub use types::*;
pub use verdict::{
    auto_land_verdict, person_spoke_since_review, scheduled_review_cmd, AutoLandBoard, AutoLandCard, CardCheck, CardLabel, SCHEDULED_REVIEW_PREFIX,
    STALE_CHECKS_REASON,
};
