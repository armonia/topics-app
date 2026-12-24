//! Read-only queries over Bun's database. Anything this reader is not sure of is
//! an error, and an error sends the request to Bun.

use rusqlite::types::ValueRef;
use rusqlite::{Connection, Row};
use serde_json::Value;

/// A column as `bun:sqlite` hands it to JavaScript. A blob has no equal here.
pub fn column(row: &Row<'_>, index: usize) -> rusqlite::Result<Value> {
    Ok(match row.get_ref(index)? {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(n) => Value::from(n),
        ValueRef::Real(f) => Value::from(f),
        ValueRef::Text(t) => Value::from(std::str::from_utf8(t).map_err(rusqlite::Error::Utf8Error)?),
        ValueRef::Blob(_) => return Err(rusqlite::Error::InvalidQuery),
    })
}

/// Every row of a query, its columns in order.
pub fn rows(db: &Connection, sql: &str, params: impl rusqlite::Params) -> rusqlite::Result<Vec<Vec<Value>>> {
    let mut statement = db.prepare_cached(sql)?;
    let width = statement.column_count();
    let found = statement.query_map(params, |row| (0..width).map(|i| column(row, i)).collect())?;
    found.collect()
}
