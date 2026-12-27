//! What the board remembers of a delivery and of its landing: the snapshot of a
//! delivery, the decisions on it, the queue of lands and the passes at boot.

pub mod backfill;
pub mod boot;
mod card_work_dirs;
mod claims;
mod delivery;
pub mod feedback;
mod land;
pub mod merge_note;
pub mod path;
pub mod pending;
pub mod preview;
pub mod queue;
pub mod report_checks;
pub mod report_probe;
pub mod sheet;
pub mod text;

pub use card_work_dirs::card_work_dirs;
pub use claims::{DeliveryGenerations, LateNote};
pub use delivery::SystemDelivery;
pub use land::{MergeOutcome, ReviewDecision};

use serde_json::{Map, Value};
use topics_server_core::rusqlite::{self, types::ValueRef, Connection, Params};

use crate::ports::{BoardRules, BoardWrite, TaskBoard};

pub type Row = Map<String, Value>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RecordError {
    /// `TaskServiceError`: the route turns `code` into a status.
    Refused { code: &'static str, message: String },
    /// The database or the owner of a table did not answer.
    Failed(String),
}

impl RecordError {
    fn refused(code: &'static str, message: impl Into<String>) -> Self {
        RecordError::Refused {
            code,
            message: message.into(),
        }
    }
    fn no_task(id: &str) -> Self {
        Self::refused("not_found", format!("task {id} not found"))
    }
}

impl std::fmt::Display for RecordError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RecordError::Refused { message, .. } | RecordError::Failed(message) => {
                f.write_str(message)
            }
        }
    }
}

impl std::error::Error for RecordError {}

impl From<rusqlite::Error> for RecordError {
    fn from(error: rusqlite::Error) -> Self {
        RecordError::Failed(error.to_string())
    }
}

/// The delivery and landing half of `TaskService`. Reads with SQL, writes
/// through the board, which is the one writer of its tables.
pub struct Records<'a> {
    pub db: &'a Connection,
    pub board: &'a dyn TaskBoard,
    pub rules: &'a dyn BoardRules,
    /// The clock, as `new Date().toISOString()` writes it.
    pub now: &'a dyn Fn() -> String,
}

impl Records<'_> {
    fn row(&self, id: &str) -> Result<Option<Row>, RecordError> {
        Ok(rows(self.db, "SELECT * FROM tasks WHERE id = ?", [id])?
            .into_iter()
            .next())
    }

    fn known(&self, id: &str) -> Result<Row, RecordError> {
        self.row(id)?.ok_or_else(|| RecordError::no_task(id))
    }

    /// The card as the API shows it.
    fn card(&self, id: &str) -> Result<Value, RecordError> {
        self.board
            .card(id)
            .ok_or_else(|| RecordError::Failed(format!("task {id} is gone")))
    }

    /// One change, committed alone. How many rows it touched.
    fn write(&self, change: BoardWrite<'_>) -> Result<usize, RecordError> {
        let counts = self.board.write(&[change]).map_err(RecordError::Failed)?;
        Ok(counts.first().copied().unwrap_or(0))
    }

    fn set(&self, id: &str, set: Vec<(&'static str, Value)>) -> Result<usize, RecordError> {
        self.write(BoardWrite::Card {
            id,
            set,
            only_if: vec![],
        })
    }

    /// `x || null`-less text of the clock plus a delay, for a retry window.
    fn later(&self, ts: &str, ms: i64) -> String {
        let from = text::parse_date(ts).unwrap_or_else(topics_server_core::js::now_ms);
        topics_server_core::js::iso_time(from + ms)
    }
}

/// Every row of a query, as JSON objects. A blob reads as null.
pub fn rows(db: &Connection, sql: &str, params: impl Params) -> rusqlite::Result<Vec<Row>> {
    let mut query = db.prepare(sql)?;
    let names: Vec<String> = query
        .column_names()
        .into_iter()
        .map(str::to_string)
        .collect();
    let found = query.query_map(params, |row| {
        let mut out = Row::new();
        for (at, name) in names.iter().enumerate() {
            let value = match row.get_ref(at)? {
                ValueRef::Null | ValueRef::Blob(_) => Value::Null,
                ValueRef::Integer(n) => n.into(),
                ValueRef::Real(n) => n.into(),
                ValueRef::Text(bytes) => String::from_utf8_lossy(bytes).into(),
            };
            out.insert(name.clone(), value);
        }
        Ok(out)
    })?;
    found.collect()
}

fn get(row: &Row, column: &str) -> Value {
    row.get(column).cloned().unwrap_or(Value::Null)
}

fn str_of<'r>(row: &'r Row, column: &str) -> Option<&'r str> {
    row.get(column).and_then(Value::as_str)
}

/// The text of a column when it is neither NULL nor empty.
fn full<'r>(row: &'r Row, column: &str) -> Option<&'r str> {
    str_of(row, column).filter(|text| !text.is_empty())
}

fn int_of(row: &Row, column: &str) -> i64 {
    row.get(column).and_then(Value::as_i64).unwrap_or(0)
}

fn is_null(row: &Row, column: &str) -> bool {
    row.get(column).is_none_or(Value::is_null)
}
