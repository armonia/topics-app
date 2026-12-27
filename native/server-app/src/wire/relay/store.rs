//! What the relay client needs from the database (`server/boot/relay.ts`).

use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value};
use topics_server_core::rusqlite::types::ValueRef;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};
use topics_server_core::Db;
use topics_server_relay::client::{Reply, ServeFuture, ShareLink, ShareStore};

pub struct Shares {
    db: Db,
}

impl Shares {
    pub fn new(db: Db) -> Self {
        Shares { db }
    }
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

fn link(db: &Connection, share_ref: &str) -> rusqlite::Result<Option<ShareLink>> {
    db.query_row("SELECT ref, key, resource_type, resource_id, expires_at, revoked_at FROM share_links WHERE ref = ?", [share_ref], |r| {
        let kind: String = r.get("resource_type")?;
        Ok(ShareLink {
            share_ref: r.get("ref")?,
            key: r.get("key")?,
            resource_type: if kind == "topic" { "topic" } else { "task" }.to_owned(),
            resource_id: r.get("resource_id")?,
            expires_at: r.get("expires_at")?,
            revoked_at: r.get("revoked_at")?,
        })
    })
    .optional()
}

fn active_refs(db: &Connection, now: i64) -> rusqlite::Result<Vec<String>> {
    db.prepare("SELECT ref FROM share_links WHERE revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 500")?
        .query_map([now], |r| r.get(0))?
        .collect()
}

/// The row of the shared resource, column by column, or `None` when it is gone.
fn resource(db: &Connection, resource_type: &str, id: &str) -> rusqlite::Result<Option<Value>> {
    let sql = if resource_type == "task" {
        "SELECT id, text, status, project_id FROM tasks WHERE id = ?"
    } else {
        "SELECT id, name, updated_at FROM topics WHERE id = ?"
    };
    let mut statement = db.prepare(sql)?;
    let names: Vec<String> = statement.column_names().into_iter().map(str::to_owned).collect();
    statement
        .query_row([id], |row| {
            let mut out = Map::new();
            for (at, name) in names.iter().enumerate() {
                let value = match row.get_ref(at)? {
                    ValueRef::Integer(i) => Value::from(i),
                    ValueRef::Real(f) => Value::from(f),
                    ValueRef::Text(t) => Value::from(String::from_utf8_lossy(t).into_owned()),
                    ValueRef::Null | ValueRef::Blob(_) => Value::Null,
                };
                out.insert(name.clone(), value);
            }
            Ok(Value::Object(out))
        })
        .optional()
}

impl ShareStore for Shares {
    fn find_link(&self, share_ref: &str) -> Option<ShareLink> {
        self.db.read_blocking(|db| link(db, share_ref)).ok().flatten()
    }

    fn serve<'a>(&'a self, link: &'a ShareLink) -> ServeFuture<'a> {
        let (kind, id) = (link.resource_type.clone(), link.resource_id.clone());
        Box::pin(async move {
            // A failed read answers nothing, as the rejected promise does in Bun.
            let row = self.db.read(move |db| resource(db, &kind, &id)).await.ok()?;
            Some(match row {
                Some(body) => Reply { status: 200, body },
                None => Reply { status: 404, body: serde_json::json!({ "error": "non disponibile" }) },
            })
        })
    }

    fn mark_opened(&self, share_ref: &str) {
        let (db, share_ref, now) = (self.db.clone(), share_ref.to_owned(), now_ms());
        // Never makes a delivery fail.
        tokio::spawn(async move {
            let written = db.write(move |db| db.execute("UPDATE share_links SET opened_count = opened_count + 1, last_opened_at = ? WHERE ref = ?", params![now, share_ref]));
            if let Err(error) = written.await {
                eprintln!("[relay] opening not recorded: {error}");
            }
        });
    }

    fn active_share_refs(&self) -> Vec<String> {
        let now = now_ms();
        self.db.read_blocking(|db| active_refs(db, now)).unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_link_is_read_and_its_resource_served_column_by_column() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE share_links (ref TEXT, key TEXT, resource_type TEXT, resource_id TEXT, created_at INTEGER, expires_at INTEGER, revoked_at INTEGER);
             CREATE TABLE tasks (id TEXT, text TEXT, status TEXT, project_id TEXT);
             INSERT INTO share_links VALUES ('a', 'k', 'task', 't1', 1, 10, NULL), ('b', 'k', 'topic', 'x', 2, 3, NULL);
             INSERT INTO tasks VALUES ('t1', 'Card', 'done', NULL);",
        )
        .unwrap();
        assert_eq!(link(&db, "a").unwrap().map(|l| (l.resource_type, l.expires_at)), Some(("task".to_owned(), 10)));
        assert!(link(&db, "nope").unwrap().is_none());
        assert_eq!(active_refs(&db, 5).unwrap(), ["a"]);
        assert_eq!(resource(&db, "task", "t1").unwrap().unwrap().to_string(), r#"{"id":"t1","text":"Card","status":"done","project_id":null}"#);
        assert_eq!(resource(&db, "task", "gone").unwrap(), None);
    }
}
