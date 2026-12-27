//! `pending-delivery-store.ts`: a delivery answered 202 must outlive the process
//! that answered it. The row comes back at boot with the same body and commit,
//! and counts its rounds so that a round cut every time does not restart for ever.
//!
//! Every call swallows its error: a row that cannot be written costs one realign
//! after a restart, an error here would cost the delivery. This table has no
//! other writer, so `db` is the connection of `Db::write`.

use serde_json::{Map, Value};
use topics_server_core::js;
use topics_server_core::rusqlite::{params, Connection};

#[derive(Clone, Debug, PartialEq)]
pub struct PendingDelivery {
    pub task_id: String,
    /// The path of the PATCH: the re-issue goes through the same door.
    pub pathname: String,
    pub body: Map<String, Value>,
    /// The commit under measure, when it was known.
    pub commit: Option<String>,
}

// A commit read later counts; a leg without one never erases it.
const KEEP: &str =
    "INSERT INTO pending_deliveries (task_id, pathname, body_json, commit_sha, created_at)
   VALUES (?, ?, ?, ?, datetime('now'))
   ON CONFLICT(task_id) DO UPDATE SET
     pathname = excluded.pathname,
     body_json = excluded.body_json,
     commit_sha = COALESCE(excluded.commit_sha, pending_deliveries.commit_sha)";

// Another commit is another delivery, and a stored NULL is "never known", not "the same".
const RESET_ON_NEW_COMMIT: &str = ",
     rounds = CASE
       WHEN excluded.commit_sha IS NOT NULL
        AND (pending_deliveries.commit_sha IS NULL
             OR excluded.commit_sha <> pending_deliveries.commit_sha) THEN 0
       ELSE pending_deliveries.rounds
     END";

/// A database restored from before the migration has no `rounds`: naming it
/// would fail the whole write.
fn has_rounds(db: &Connection) -> bool {
    db.query_row(
        "SELECT 1 FROM pragma_table_info('pending_deliveries') WHERE name = 'rounds'",
        [],
        |_| Ok(()),
    )
    .is_ok()
}

pub fn save_pending_delivery(db: &Connection, entry: &PendingDelivery) {
    let sql = if has_rounds(db) {
        format!("{KEEP}{RESET_ON_NEW_COMMIT}")
    } else {
        KEEP.to_string()
    };
    let body = js::stringify(&Value::Object(entry.body.clone()));
    let _ = db.execute(
        &sql,
        params![entry.task_id, entry.pathname, body, entry.commit],
    );
}

/// One more round, and the count after it; 0 when it cannot be counted, which
/// reads as "carry on".
pub fn bump_pending_delivery_round(db: &Connection, task: &str) -> i64 {
    db.query_row(
        "UPDATE pending_deliveries SET rounds = rounds + 1 WHERE task_id = ? RETURNING rounds",
        [task],
        |r| r.get(0),
    )
    .unwrap_or(0)
}

pub fn forget_pending_delivery(db: &Connection, task: &str) {
    let _ = db.execute("DELETE FROM pending_deliveries WHERE task_id = ?", [task]);
}

/// Every delivery a previous process was waiting on. A row that does not parse is dropped.
pub fn load_pending_deliveries(db: &Connection) -> Vec<PendingDelivery> {
    let read = || -> topics_server_core::rusqlite::Result<Vec<(String, String, String, Option<String>)>> {
        db.prepare("SELECT task_id, pathname, body_json, commit_sha FROM pending_deliveries")?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .collect()
    };
    let mut out = Vec::new();
    for (task_id, pathname, body, commit) in read().unwrap_or_default() {
        match serde_json::from_str(&body) {
            Ok(Value::Object(body)) => out.push(PendingDelivery {
                task_id,
                pathname,
                body,
                commit,
            }),
            _ => forget_pending_delivery(db, &task_id),
        }
    }
    out
}
