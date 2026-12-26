//! The rows of a SELECT as objects (`server/lib/wide-rows.ts`). The TypeScript
//! exists to dodge a cost of `bun:sqlite` that rusqlite does not have, so only
//! its answer is kept: what `statement.all()` returns.

use rusqlite::types::ValueRef;
use rusqlite::{Params, Statement};
use serde_json::{Map, Value};

/// A blob is written as `JSON.stringify` writes a `Uint8Array`.
fn value(v: ValueRef<'_>) -> Value {
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => i.into(),
        ValueRef::Real(f) => serde_json::Number::from_f64(f).map_or(Value::Null, Value::Number),
        ValueRef::Text(t) => String::from_utf8_lossy(t).into_owned().into(),
        ValueRef::Blob(b) => Value::Object(b.iter().enumerate().map(|(i, x)| (i.to_string(), (*x).into())).collect()),
    }
}

pub fn all_wide_rows(statement: &mut Statement<'_>, params: impl Params) -> rusqlite::Result<Vec<Map<String, Value>>> {
    let names: Vec<String> = statement.column_names().into_iter().map(str::to_owned).collect();
    let mut rows = statement.query(params)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let mut object = Map::new();
        for (i, name) in names.iter().enumerate() {
            object.insert(name.clone(), value(row.get_ref(i)?));
        }
        out.push(object);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_in_select_order_whatever_the_width() {
        let db = rusqlite::Connection::open_in_memory().expect("memory db");
        let columns: Vec<String> = (0..75).map(|i| format!("{i} AS c{i}")).collect();
        let mut statement = db.prepare(&format!("SELECT {}", columns.join(","))).expect("select");
        let rows = all_wide_rows(&mut statement, []).expect("rows");
        assert_eq!(rows[0].keys().next().map(String::as_str), Some("c0"));
        assert_eq!(rows[0]["c74"], 74);
    }
}
