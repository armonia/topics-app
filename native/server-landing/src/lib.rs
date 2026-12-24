//! The landing part of the Topics server: how an approved delivery reaches main.
//!
//! [`api`] is what the rest of the server calls. Everything here blocks (git,
//! GitHub, the database): call it off the async threads.

pub mod api;
