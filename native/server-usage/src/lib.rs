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
pub mod js;
pub mod machine;
pub mod people;
pub mod projects;
pub mod slice;
pub mod sql;
pub mod transcripts;
pub mod version;

pub use rusqlite;
pub use slice::{Env, Reply, Route, Usage};
