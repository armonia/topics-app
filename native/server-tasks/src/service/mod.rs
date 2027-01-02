//! The board service (`server/services/tasks.ts` and `tasks/*`), by area.

pub(crate) mod ask_fields;
pub(crate) mod ask_once;
mod asking;
pub(crate) mod comments;
pub(crate) mod core;
pub(crate) mod deps;
#[cfg(test)]
mod deps_tests;
mod family;
mod review_card;
mod review_facts;
mod review_words;
pub(crate) mod land;
mod list_json;
pub(crate) mod mapping;
pub(crate) mod thread_text;
pub(crate) mod owner_quote;
pub(crate) mod owner_request;
#[cfg(test)]
mod owner_request_tests;
pub(crate) mod query;
pub(crate) mod status;
mod subtask_counts;
pub(crate) mod triage;
pub(crate) mod version_comments;
pub(crate) mod work_clock;
pub(crate) mod worktree;
pub(crate) mod write;
