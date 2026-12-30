//! Small pieces of JavaScript behaviour the `checks` modules share.

use serde_json::Value;
use topics_server_core::rusqlite::{types::ValueRef, Connection, Params};

/// `Date.parse` for the ISO forms the server stores. A form without a zone is
/// read as UTC (JavaScript reads it as local time).
pub fn parse_date(text: &str) -> Option<i64> {
    topics_server_js::parse_iso_day(text).map(|date| date.utc_ms())
}

/// `Math.round`.
pub use topics_server_js::round;

/// `Math.round(n * 10) / 10`.
pub fn round1(n: f64) -> f64 {
    round(n * 10.0) / 10.0
}

/// A number as `String(n)` writes it.
pub fn num(n: f64) -> String {
    topics_server_core::js::number(n)
}

pub use topics_server_js::truthy;

/// A string field of an object, `None` when absent or not a string.
pub fn text<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

pub use topics_server_js::utf16_head as js_head;

/// The rows of a query as objects, columns in order, like `db.query(sql).all()`.
pub fn rows(db: &Connection, sql: &str, params: impl Params) -> Result<Vec<Value>, String> {
    let mut statement = db.prepare(sql).map_err(|e| e.to_string())?;
    let names: Vec<String> = statement.column_names().map(str::to_string).collect();
    let mut found = statement.query(params).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    while let Some(row) = found.next().map_err(|e| e.to_string())? {
        let mut object = serde_json::Map::new();
        for (i, name) in names.iter().enumerate() {
            let value = match row.get_ref(i).map_err(|e| e.to_string())? {
                ValueRef::Null | ValueRef::Blob(_) => Value::Null,
                ValueRef::Integer(n) => Value::from(n),
                ValueRef::Real(f) => Value::from(f),
                ValueRef::Text(t) => Value::from(String::from_utf8_lossy(t).into_owned()),
            };
            object.insert(name.clone(), value);
        }
        out.push(Value::Object(object));
    }
    Ok(out)
}

/// The first row of a query, like `db.query(sql).get()`.
pub fn row(db: &Connection, sql: &str, params: impl Params) -> Result<Option<Value>, String> {
    Ok(rows(db, sql, params)?.into_iter().next())
}
