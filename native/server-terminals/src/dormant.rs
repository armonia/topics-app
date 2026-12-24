//! `GET /api/terminal/sessions/dormant`: the rows a restart left without a PTY.

use rusqlite::types::ValueRef;
use rusqlite::{Connection, Row};
use serde_json::{json, Map, Value};

use crate::Reply;

/// The rows of a person's terminals, not of sub-agents.
const NOT_A_SUBAGENT: &str = "(parent_session_key IS NULL OR parent_session_key = '')";

fn column(row: &Row, name: &str) -> rusqlite::Result<Option<Value>> {
    Ok(match row.get_ref(name)? {
        ValueRef::Null => Some(Value::Null),
        ValueRef::Integer(n) => Some(json!(n)),
        ValueRef::Text(text) => Some(json!(String::from_utf8_lossy(text))),
        // Nothing writes these: how Bun would print them is not reproduced.
        ValueRef::Real(_) | ValueRef::Blob(_) => None,
    })
}

fn session(row: &Row) -> rusqlite::Result<Option<Value>> {
    let mut out = Map::new();
    for (key, name) in [("id", "id"), ("name", "name"), ("cwd", "cwd"), ("command", "command"), ("type", "type"), ("createdAt", "created_at")] {
        let Some(value) = column(row, name)? else { return Ok(None) };
        out.insert(key.into(), value);
    }
    let Some(claude) = column(row, "claude_session_id")? else { return Ok(None) };
    let claude = if claude == json!("") || claude == json!(0) { Value::Null } else { claude };
    out.insert("claudeSessionId".into(), claude);
    // `skip_permissions !== 0`: only the number zero is false.
    let skip = !matches!(row.get_ref("skip_permissions")?, ValueRef::Integer(0));
    out.insert("skipPermissions".into(), json!(skip));
    Ok(Some(Value::Object(out)))
}

/// `cwd` is the query parameter: an empty one lists every folder, as in Bun.
pub fn list(db: &Connection, cwd: Option<&str>) -> Option<Reply> {
    let cwd = cwd.filter(|c| !c.is_empty());
    let filter = if cwd.is_some() { " AND cwd = ?" } else { "" };
    let sql = format!("SELECT * FROM terminal_sessions WHERE status = 'dormant' AND {NOT_A_SUBAGENT}{filter}");
    let mut statement = db.prepare(&sql).ok()?;
    let mut rows = statement.query(rusqlite::params_from_iter(cwd)).ok()?;
    let mut list = Vec::new();
    while let Some(row) = rows.next().ok()? {
        list.push(session(row).ok()??);
    }
    Some(Reply::json(200, &Value::Array(list)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_dormant_terminals_of_a_person() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE terminal_sessions (id TEXT, name TEXT, cwd TEXT, command TEXT, type TEXT, created_at TEXT,
                claude_session_id TEXT, skip_permissions INTEGER, status TEXT, parent_session_key TEXT);
             INSERT INTO terminal_sessions VALUES ('a','one','/w','/bin/sh','shell','2026-01-01','',0,'dormant',NULL);
             INSERT INTO terminal_sessions VALUES ('b','two','/x',NULL,'claude-code',NULL,'c',NULL,'dormant','');
             INSERT INTO terminal_sessions VALUES ('c','child','/w','x','shell','d',NULL,1,'dormant','topic:1');
             INSERT INTO terminal_sessions VALUES ('d','live','/w','x','shell','d',NULL,1,'active',NULL);",
        )
        .unwrap();
        assert_eq!(
            list(&db, Some("/w")).unwrap().body,
            r#"[{"id":"a","name":"one","cwd":"/w","command":"/bin/sh","type":"shell","createdAt":"2026-01-01","claudeSessionId":null,"skipPermissions":false}]"#
        );
        let all: Value = serde_json::from_str(&list(&db, Some("")).unwrap().body).unwrap();
        assert_eq!(all.as_array().unwrap().len(), 2);
        assert_eq!(all[1]["skipPermissions"], true);
    }

    #[test]
    fn a_database_without_the_table_is_left_to_bun() {
        assert_eq!(list(&Connection::open_in_memory().unwrap(), None), None);
    }
}
