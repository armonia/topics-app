//! The read half of `server/usage/card-actions.ts`. The register has one writer,
//! Bun, the backfill included: whoever serves this asks Bun for the first read
//! after a start (`slice.rs`).

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::{js, sql};

pub fn read(db: &Connection, query: &str, now_ms: i64) -> Value {
    let asked = js::param(query, "since").map(|s| js::number(&s)).unwrap_or(0.0);
    let since = if asked == 0.0 || asked.is_nan() { (now_ms - 7 * 86_400_000) as f64 } else { asked };
    json!({ "actions": rows(db, since).unwrap_or_default() })
}

fn rows(db: &Connection, since: f64) -> rusqlite::Result<Vec<Value>> {
    let mut statement = db.prepare(
        "SELECT a.at, a.task_id AS taskId, a.project_id AS projectId, p.path AS projectPath, a.kind \
         FROM card_actions a LEFT JOIN projects p ON p.id = a.project_id WHERE a.at >= ? ORDER BY a.at",
    )?;
    let rows = statement.query_map([since], |row| {
        Ok(json!({ "at": sql::value(row, 0), "taskId": sql::value(row, 1), "projectId": sql::value(row, 2), "projectPath": sql::value(row, 3), "kind": sql::value(row, 4) }))
    })?;
    rows.collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_from_since_with_the_folder_of_the_board() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE card_actions (at INT, task_id TEXT, project_id TEXT, kind TEXT); CREATE TABLE projects (id TEXT, path TEXT);
             INSERT INTO card_actions VALUES (5, 't', 'p', 'write'), (1, NULL, 'p', 'write'); INSERT INTO projects VALUES ('p', '/x');",
        )
        .unwrap();
        assert_eq!(read(&db, "since=2", 0).to_string(), r#"{"actions":[{"at":5,"taskId":"t","projectId":"p","projectPath":"/x","kind":"write"}]}"#);
    }
}
