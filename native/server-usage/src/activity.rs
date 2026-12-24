//! `GET /api/activity/log`: `server/routes/activity.ts` and `listActivity` of `server/db/activity-log.ts`.

use rusqlite::types::Value as Bind;
use rusqlite::{params_from_iter, Connection};
use serde_json::{json, Map, Value};

use crate::{js, sql};

pub fn log(db: &Connection, query: &str) -> Value {
    let level = js::param(query, "level").filter(|l| ["debug", "info", "warn", "error"].contains(&l.as_str()));
    let filled = |name: &str| js::param(query, name).filter(|v| !v.is_empty());
    let limit = js::parse_int(&filled("limit").unwrap_or_else(|| "200".into()));
    json!({ "rows": list(db, level, filled("category"), filled("sessionKey"), filled("since"), limit).unwrap_or_default() })
}

/// Any failure is an empty list, as in Bun, where a limit that is not a number fails too.
fn list(db: &Connection, level: Option<String>, category: Option<String>, session: Option<String>, since: Option<String>, limit: Option<f64>) -> Option<Vec<Value>> {
    let limit = limit?.clamp(1.0, 1000.0) as i64;
    let mut clauses = Vec::new();
    let mut binds = Vec::new();
    for (clause, value) in [("level = ?", level), ("category = ?", category), ("session_key = ?", session), ("timestamp >= ?", since)] {
        if let Some(value) = value {
            clauses.push(clause);
            binds.push(Bind::Text(value));
        }
    }
    binds.push(Bind::Integer(limit));
    let filter = if clauses.is_empty() { String::new() } else { format!("WHERE {}", clauses.join(" AND ")) };
    let mut statement = db.prepare(&format!("SELECT * FROM activity_log {filter} ORDER BY timestamp DESC LIMIT ?")).ok()?;
    let names: Vec<String> = statement.column_names().into_iter().map(String::from).collect();
    let rows = statement
        .query_map(params_from_iter(binds), |row| {
            Ok(Value::Object(names.iter().enumerate().map(|(i, name)| (name.clone(), sql::value(row, i))).collect::<Map<_, _>>()))
        })
        .ok()?;
    rows.collect::<Result<_, _>>().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE activity_log (id TEXT, timestamp TEXT, level TEXT, category TEXT, session_key TEXT);
             INSERT INTO activity_log VALUES ('a', '2026-01-01', 'info', 'chat', NULL), ('b', '2026-01-02', 'error', 'chat', 's');",
        )
        .unwrap();
        db
    }

    #[test]
    fn filters_orders_and_clamps() {
        let db = db();
        assert_eq!(log(&db, "").to_string(), r#"{"rows":[{"id":"b","timestamp":"2026-01-02","level":"error","category":"chat","session_key":"s"},{"id":"a","timestamp":"2026-01-01","level":"info","category":"chat","session_key":null}]}"#);
        assert_eq!(log(&db, "level=error&limit=0")["rows"].as_array().unwrap().len(), 1);
        assert_eq!(log(&db, "level=loud")["rows"].as_array().unwrap().len(), 2);
        assert_eq!(log(&db, "limit=many")["rows"].as_array().unwrap().len(), 0);
    }
}
