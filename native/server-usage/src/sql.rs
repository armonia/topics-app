//! Rows read as `bun:sqlite` hands them to JavaScript.

use rusqlite::types::ValueRef;
use rusqlite::Row;
use serde_json::Value;

use crate::js;

/// One cell as JSON. A column that does not exist reads as `null`.
pub fn value(row: &Row<'_>, at: usize) -> Value {
    match row.get_ref(at) {
        Ok(ValueRef::Integer(n)) => Value::from(n),
        Ok(ValueRef::Real(x)) => js::num(x),
        Ok(ValueRef::Text(t)) => Value::from(String::from_utf8_lossy(t).into_owned()),
        // A `Uint8Array` is stringified as an object of its indexes.
        Ok(ValueRef::Blob(b)) => Value::Object(b.iter().enumerate().map(|(i, x)| (i.to_string(), Value::from(*x))).collect()),
        Ok(ValueRef::Null) | Err(_) => Value::Null,
    }
}

pub fn number(row: &Row<'_>, at: usize) -> Option<f64> {
    match row.get_ref(at) {
        Ok(ValueRef::Integer(n)) => Some(n as f64),
        Ok(ValueRef::Real(x)) => Some(x),
        Ok(ValueRef::Text(t)) => std::str::from_utf8(t).ok().map(js::number),
        _ => None,
    }
}

/// `?? 0`.
pub fn figure(row: &Row<'_>, at: usize) -> f64 {
    number(row, at).unwrap_or(0.0)
}

pub fn text(row: &Row<'_>, at: usize) -> Option<String> {
    match row.get_ref(at) {
        Ok(ValueRef::Text(t)) => Some(String::from_utf8_lossy(t).into_owned()),
        Ok(ValueRef::Integer(n)) => Some(n.to_string()),
        _ => None,
    }
}
