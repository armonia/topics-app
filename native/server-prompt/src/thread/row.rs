//! A SQLite row and the JavaScript habits the message code leans on.

use std::sync::Arc;

use serde_json::{Map, Value};
use topics_server_core::rusqlite::{self, params_from_iter, types::Value as SqlValue, types::ValueRef, Connection};

use crate::jsx;

/// One selected row: a column that was not selected is absent (`undefined`).
/// The names belong to the statement: every row of it shares them.
pub(crate) struct Row {
    names: Arc<[String]>,
    values: Vec<SqlValue>,
}

impl Row {
    pub fn get(&self, name: &str) -> Option<&SqlValue> {
        self.names.iter().position(|n| n == name).and_then(|at| self.values.get(at))
    }

    /// The JSON of a column; `Null` for NULL and for an absent one.
    pub fn json(&self, name: &str) -> Value {
        self.get(name).map(sql_to_json).unwrap_or(Value::Null)
    }

    pub fn truthy(&self, name: &str) -> bool {
        match self.get(name) {
            None | Some(SqlValue::Null) => false,
            Some(SqlValue::Integer(i)) => *i != 0,
            Some(SqlValue::Real(f)) => *f != 0.0 && !f.is_nan(),
            Some(SqlValue::Text(t)) => !t.is_empty(),
            Some(SqlValue::Blob(_)) => true,
        }
    }

    /// `String(row[name])`.
    pub fn string(&self, name: &str) -> String {
        match self.get(name) {
            None => "undefined".into(),
            Some(SqlValue::Text(t)) => t.clone(),
            Some(v) => js_string(&sql_to_json(v)),
        }
    }

    pub fn int(&self, name: &str) -> Option<i64> {
        match self.get(name) {
            Some(SqlValue::Integer(i)) => Some(*i),
            Some(SqlValue::Real(f)) => Some(*f as i64),
            _ => None,
        }
    }
}

pub(crate) fn sql_to_json(value: &SqlValue) -> Value {
    match value {
        SqlValue::Null => Value::Null,
        SqlValue::Integer(i) => Value::from(*i),
        SqlValue::Real(f) => Value::from(*f),
        SqlValue::Text(t) => Value::from(t.as_str()),
        SqlValue::Blob(b) => Value::from(b.clone()),
    }
}

/// How `bun:sqlite` binds a JavaScript value.
pub(crate) fn json_to_sql(value: &Value) -> SqlValue {
    match value {
        Value::Null => SqlValue::Null,
        Value::Bool(b) => SqlValue::Integer(i64::from(*b)),
        Value::Number(n) => match n.as_i64() {
            Some(i) => SqlValue::Integer(i),
            None => SqlValue::Real(n.as_f64().unwrap_or(0.0)),
        },
        Value::String(s) => SqlValue::Text(s.clone()),
        other => SqlValue::Text(jsx::stringify(other)),
    }
}

pub(crate) fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `value || null`.
pub(crate) fn or_null(value: Option<&Value>) -> SqlValue {
    match value {
        Some(v) if truthy(Some(v)) => json_to_sql(v),
        _ => SqlValue::Null,
    }
}

/// `value ?? null`.
pub(crate) fn nullish(value: Option<&Value>) -> SqlValue {
    value.map(json_to_sql).unwrap_or(SqlValue::Null)
}

/// `String(value)`.
pub(crate) fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::String(s) => s.clone(),
        Value::Number(n) => jsx::number(n.as_f64().unwrap_or(f64::NAN)),
        other => other.to_string(),
    }
}

fn read_row(names: &Arc<[String]>, row: &rusqlite::Row<'_>) -> rusqlite::Result<Row> {
    let mut out = Vec::with_capacity(names.len());
    for i in 0..names.len() {
        out.push(match row.get_ref(i)? {
            ValueRef::Text(t) => SqlValue::Text(String::from_utf8_lossy(t).into_owned()),
            ValueRef::Null => SqlValue::Null,
            ValueRef::Integer(i) => SqlValue::Integer(i),
            ValueRef::Real(f) => SqlValue::Real(f),
            ValueRef::Blob(b) => SqlValue::Blob(b.to_vec()),
        });
    }
    Ok(Row { names: names.clone(), values: out })
}

pub(crate) fn all(db: &Connection, sql: &str, params: &[SqlValue]) -> rusqlite::Result<Vec<Row>> {
    let mut statement = db.prepare_cached(sql)?;
    let names: Arc<[String]> = statement.column_names().map(str::to_string).collect();
    let mut rows = statement.query(params_from_iter(params.iter()))?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        out.push(read_row(&names, row)?);
    }
    Ok(out)
}

pub(crate) fn first(db: &Connection, sql: &str, params: &[SqlValue]) -> rusqlite::Result<Option<Row>> {
    let mut statement = db.prepare_cached(sql)?;
    let names: Arc<[String]> = statement.column_names().map(str::to_string).collect();
    let mut rows = statement.query(params_from_iter(params.iter()))?;
    rows.next()?.map(|row| read_row(&names, row)).transpose()
}

pub(crate) fn run(db: &Connection, sql: &str, params: &[SqlValue]) -> rusqlite::Result<usize> {
    db.prepare_cached(sql)?.execute(params_from_iter(params.iter()))
}

pub(crate) fn text(value: &str) -> SqlValue {
    SqlValue::Text(value.to_string())
}

/// `$name` parameters: each one the statement declares, NULL when not given.
pub(crate) fn run_named(db: &Connection, sql: &str, params: &[(&str, SqlValue)]) -> rusqlite::Result<usize> {
    let mut statement = db.prepare_cached(sql)?;
    for index in 1..=statement.parameter_count() {
        let value = statement
            .parameter_name(index)
            .and_then(|name| params.iter().find(|(n, _)| *n == &name[1..]))
            .map(|(_, v)| v.clone())
            .unwrap_or(SqlValue::Null);
        statement.raw_bind_parameter(index, value)?;
    }
    statement.raw_execute()
}

/// The keys of an object, `{}` for anything else.
pub(crate) fn object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

/// The one statement with a named session key (`$sk`), one row of it.
pub(crate) fn all_named_session(db: &Connection, sql: &str, session_key: &str) -> rusqlite::Result<Option<Row>> {
    let mut statement = db.prepare_cached(sql)?;
    let names: Arc<[String]> = statement.column_names().map(str::to_string).collect();
    if let Some(index) = statement.parameter_index("$sk")? {
        statement.raw_bind_parameter(index, session_key)?;
    }
    let mut rows = statement.raw_query();
    rows.next()?.map(|row| read_row(&names, row)).transpose()
}
