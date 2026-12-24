//! Slice S7 of the Rust port: the read routes of usage and dashboards that need
//! nothing but the database and the files on disk. The routes that answer from
//! the live memory of the Bun process stay in Bun.
//!
//! Every module is the translation of the TypeScript file its header names, over
//! a `rusqlite::Connection` and plain values. Nothing here writes the database.

pub mod activity;
pub mod agents;
pub mod card_actions;
pub mod dashboard;
pub mod dispatch;
pub mod js;
pub mod people;
pub mod projects;
pub mod slice;
pub mod sql;
pub mod top_sessions;
pub mod transcripts;

pub use dispatch::{Env, Reply, Route, Usage};
pub use slice::UsageSlice;
