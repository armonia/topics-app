//! Area `housekeeping` of the slice: cleanups, retention, trash, file watching,
//! the health of the served bundle and of the server's own loop.
//!
//! Periodic jobs are state machines or single rounds: the wiring owns the timers
//! and decides which machine runs them.

pub mod backups;
pub mod bundle;
pub mod database;
pub mod file_tree;
pub mod keep_awake;
pub mod log_buffer;
pub mod loop_health;
pub mod manifest_order;
pub mod media_cleanup;
pub mod own_ignored;
pub mod ports;
pub mod publish;
pub mod replica;
pub mod retention;
pub mod saving;
pub mod self_memory;
pub mod state;
pub mod temp_hygiene;
pub mod trash;
pub mod ui_state;
mod util;
pub mod watcher;
