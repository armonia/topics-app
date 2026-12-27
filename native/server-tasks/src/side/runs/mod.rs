//! Services around the run of a card: attempts, models, diffs, browser tabs,
//! intake, titles and the questions routed to the thread.
//!
//! Left to the director: `server/boot/tasks-router.ts` is boot wiring (it only
//! hands other services to the router). Dead: the runtime of
//! `task-model-picker.ts` (only its `TaskPlan` type is used by the server).

pub mod ask_routing;
pub mod attempts;
pub mod auto_model;
pub mod auto_plan;
pub mod coding_models;
pub mod diff_file;
pub mod diff_range;
pub mod elsewhere;
pub mod intake;
pub mod model_catalog;
pub mod tab_persist;
pub mod tab_teardown;
pub mod title;
mod text;
