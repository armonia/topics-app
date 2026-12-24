//! `server/services/retry-ceiling-store.ts`: "commit, tries, at" kept in three
//! columns of `tasks`. The connection must be the writer of `tasks`.

use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};

/// The three columns one ceiling owns; names come from code, never from a request.
pub struct RetryColumns {
    pub commit: &'static str,
    pub tries: &'static str,
    pub at: &'static str,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RetryRecord {
    pub commit: String,
    pub at: i64,
    pub tries: i64,
}

pub fn get(db: &Connection, c: &RetryColumns, task_id: &str) -> rusqlite::Result<Option<RetryRecord>> {
    let sql = format!("SELECT {}, {}, {} FROM tasks WHERE id = ?", c.commit, c.tries, c.at);
    let row = db
        .query_row(&sql, [task_id], |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<i64>>(1)?, r.get::<_, Option<i64>>(2)?)))
        .optional()?;
    Ok(row.and_then(|(commit, tries, at)| {
        commit.filter(|c| !c.is_empty()).map(|commit| RetryRecord { commit, tries: tries.unwrap_or(0), at: at.unwrap_or(0) })
    }))
}

pub fn set(db: &Connection, c: &RetryColumns, task_id: &str, record: &RetryRecord) -> rusqlite::Result<()> {
    let sql = format!("UPDATE tasks SET {} = ?, {} = ?, {} = ? WHERE id = ?", c.commit, c.tries, c.at);
    db.execute(&sql, params![record.commit, record.tries, record.at, task_id]).map(|_| ())
}
