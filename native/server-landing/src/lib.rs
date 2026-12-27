//! The landing part of the Topics server: how an approved delivery reaches main.
//!
//! [`api`] is what the rest of the server calls. Everything here blocks (git,
//! GitHub, the database): call it off the async threads.

pub mod api;
pub mod auto_merge;
pub mod conflict;
pub mod flow;
pub mod github;
pub mod history;
pub mod ports;
pub mod records;
pub mod testing;
