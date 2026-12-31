//! The database of the Topics server: `server/db.ts`, `server/db/**` and the
//! migrations they run, in Rust, with the same file as the result.
//!
//! No global state. What the TypeScript modules import from outside (the clock,
//! `crypto.randomUUID`, the console) comes in through [`Env`]; the database is
//! a parameter.

mod container_records;
mod database;
mod env;
mod error;
mod js;
mod migrate;
mod split_sql;
mod steps;

pub mod activity_log;
pub mod auto_model;
pub mod compaction_markers;
pub mod message_tree;
pub mod notification_log;
pub mod session_context;

pub use database::{
    database_file_path, resolve_data_dir, Database, OpenOptions, Opened, Unregister, LIVE_DB_NAME,
    RETIRED_DB_NAME,
};
pub use env::{Env, SystemEnv};
pub use error::{Error, Result};
pub use js::iso_from_millis;
pub use migrate::{embedded_migrations, migration, run_migrations, unknown_migrations, MigrationSource};
pub use split_sql::split_sql;
pub use steps::{decode_col, own_words};

/// The SQLite this crate is linked with, for callers that open their own handle.
pub use rusqlite;
