//! The task and board routes of the Topics server (ownership voice
//! `tasks-routes`): `/api/boards/*`, `/api/all-boards/*`, the session and
//! orchestrator task surfaces and the guest one.

pub mod api;
pub mod ports;
mod router;

pub use api::{claims, Job, Outcome, Reply, Request, TasksApi};
pub use ports::Ports;
