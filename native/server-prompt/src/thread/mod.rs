//! The message thread (`server/app-context/`): row codec and active thread,
//! appends and partial turns, branches, and the registry of running streams.
//!
//! A message is the JSON object Bun hands around (`StoredMessage`), with its
//! keys in the same order.

mod branches;
mod reads;
mod row;
pub mod statements;
mod streams;
mod writes;

use serde_json::{Map, Value};
use topics_server_core::rusqlite::{self, Connection};

use crate::ports::ThreadPorts;

pub use reads::{load_history, messages_path, restore_tool_calls_from_blocks, LoadOpts, ThreadWindow};
pub use streams::{ActiveStream, EndStreamOpts, StreamRegistry};
pub use writes::Author;

pub type Message = Map<String, Value>;

#[derive(Debug)]
pub enum ThreadError {
    Sqlite(rusqlite::Error),
    /// A `TypeError` or a thrown error of the JavaScript, with what it was about.
    Type(String),
}

impl std::fmt::Display for ThreadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ThreadError::Sqlite(rusqlite::Error::SqliteFailure(_, Some(message))) => f.write_str(message),
            ThreadError::Sqlite(error) => write!(f, "{error}"),
            ThreadError::Type(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for ThreadError {}

impl From<rusqlite::Error> for ThreadError {
    fn from(error: rusqlite::Error) -> Self {
        ThreadError::Sqlite(error)
    }
}

/// A row of the thread skeleton.
#[derive(Debug, Clone)]
pub struct SkeletonRow {
    pub id: String,
    pub parent_id: Option<String>,
    pub branch_index: Option<i64>,
    pub partial: Option<i64>,
    pub role: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SkeletonEntry {
    pub row: SkeletonRow,
    pub sibling_count: usize,
    pub active_branch_index: i64,
}

/// The reads and writes of one database connection.
pub struct Thread<'a> {
    pub db: &'a Connection,
    pub ports: &'a dyn ThreadPorts,
}

impl<'a> Thread<'a> {
    pub fn new(db: &'a Connection, ports: &'a dyn ThreadPorts) -> Self {
        Self { db, ports }
    }

    /// `db.transaction`: nests like the one of `bun:sqlite`.
    pub(crate) fn transaction<T>(&self, work: impl FnOnce() -> Result<T, ThreadError>) -> Result<T, ThreadError> {
        self.db.execute_batch("SAVEPOINT thread_tx")?;
        match work() {
            Ok(value) => {
                self.db.execute_batch("RELEASE thread_tx")?;
                Ok(value)
            }
            Err(error) => {
                self.db.execute_batch("ROLLBACK TO thread_tx; RELEASE thread_tx")?;
                Err(error)
            }
        }
    }
}

/// Unused: the thread area needs callbacks into Bun and has its own driver,
/// `src/bin/thread_driver.rs`.
pub fn drive(op: &str, _args: &Value) -> Result<Value, String> {
    Err(format!("unknown op {op}"))
}
