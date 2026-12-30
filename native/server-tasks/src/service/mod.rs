//! The board service (`server/services/tasks.ts` and `tasks/*`), by area.

pub(crate) mod comments;
pub(crate) mod core;
pub(crate) mod deps;
#[cfg(test)]
mod deps_tests;
mod family;
pub(crate) mod land;
mod list_json;
pub(crate) mod mapping;
pub(crate) mod owner_quote;
pub(crate) mod owner_request;
#[cfg(test)]
mod owner_request_tests;
pub(crate) mod query;
pub(crate) mod status;
pub(crate) mod triage;
pub(crate) mod version_comments;
pub(crate) mod work_clock;
pub(crate) mod worktree;
pub(crate) mod write;
