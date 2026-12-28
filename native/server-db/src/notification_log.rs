//! `server/db/notification-log.ts`: the only writer of `notification_log` and the
//! reader the history uses, with the rules of `shared/notification-log.ts` that
//! the writer applies. Best-effort: every error is a warning.

use rusqlite::types::Value;
use rusqlite::{params, Connection, OptionalExtension};

use crate::js;
use crate::{Env, Error, Result};

const DEDUPE_MS: i64 = 10_000;
const MAX_ROWS: i64 = 500;
const MAX_AGE_DAYS: i64 = 30;
const PAGE_SIZE: f64 = 50.0;
const KINDS: [&str; 9] = [
    "task-review",
    "task-parked",
    "chat-message",
    "chat-error",
    "session",
    "terminal",
    "approval",
    "system",
    "other",
];

#[derive(Debug, Clone, Default)]
pub struct RecordInput {
    pub kind: String,
    pub title: String,
    pub body: Option<String>,
    pub target_kind: Option<String>,
    pub target_id: Option<String>,
    pub dedupe_key: String,
    pub group_key: Option<String>,
    pub source: Option<String>,
    pub seen: bool,
}

/// A row as the client reads it.
#[derive(Debug, Clone, PartialEq)]
pub struct Notification {
    pub id: Value,
    pub created_at: Value,
    pub kind: String,
    pub title: Value,
    pub body: Value,
    pub target_kind: Option<String>,
    pub target_id: Value,
    pub target_url: Value,
    pub source: String,
    pub group_key: Value,
    pub seen_at: Value,
}

fn non_empty(v: Option<&str>) -> Option<&str> {
    v.filter(|s| !s.is_empty())
}

/// The route a click opens: `/task/<id>` or `/topic/<id>`.
fn target_url(kind: Option<&str>, id: Option<&str>) -> Option<String> {
    let (kind, id) = (non_empty(kind)?, non_empty(id)?);
    Some(if kind == "task" {
        format!("/task/{id}")
    } else {
        format!("/topic/{id}")
    })
}

fn default_group_key(kind: Option<&str>, id: Option<&str>) -> Option<String> {
    Some(format!("{}:{}", non_empty(kind)?, non_empty(id)?))
}

fn iso(ms: i64) -> Result<String> {
    js::iso_from_millis(ms).ok_or_else(|| Error::Other("Invalid Date".into()))
}

fn to_row(r: [Value; 11]) -> Notification {
    let [id, created_at, kind, title, body, target_kind, target_id, target_url, source, group_key, seen_at] =
        r;
    let text = |v: &Value| match v {
        Value::Text(s) => Some(s.clone()),
        _ => None,
    };
    Notification {
        id,
        created_at,
        kind: text(&kind)
            .filter(|k| KINDS.contains(&k.as_str()))
            .unwrap_or_else(|| "other".into()),
        title,
        body: match body {
            Value::Null => Value::Text(String::new()),
            v => v,
        },
        target_kind: text(&target_kind).filter(|k| k == "task" || k == "topic"),
        target_id,
        target_url,
        source: if text(&source).as_deref() == Some("push") {
            "push".into()
        } else {
            "banner".into()
        },
        group_key,
        seen_at,
    }
}

const COLUMNS: &str =
    "id, created_at, kind, title, body, target_kind, target_id, target_url, source, group_key, seen_at";

/// Writes a notification. The row if it is NEW, `None` if it is a duplicate
/// inside the dedupe window or the write failed.
pub fn record_notification(
    db: &Connection,
    env: &dyn Env,
    input: &RecordInput,
    now: i64,
) -> Option<Notification> {
    let run = || -> Result<Option<Notification>> {
        let cutoff = iso(now.saturating_sub(DEDUPE_MS))?;
        let duplicate = db
            .query_row(
                "SELECT id FROM notification_log WHERE dedupe_key = ? AND created_at > ? LIMIT 1",
                params![input.dedupe_key, cutoff],
                |_| Ok(()),
            )
            .optional()?;
        if duplicate.is_some() {
            return Ok(None);
        }
        let kind = input.target_kind.as_deref();
        let id = input.target_id.as_deref();
        let text = |v: Option<String>| v.map_or(Value::Null, Value::Text);
        let row: [Value; 11] = [
            Value::Text(env.new_id()?),
            Value::Text(iso(now)?),
            Value::Text(input.kind.clone()),
            Value::Text(input.title.clone()),
            Value::Text(input.body.clone().unwrap_or_default()),
            text(input.target_kind.clone()),
            text(input.target_id.clone()),
            text(target_url(kind, id)),
            Value::Text(input.source.clone().unwrap_or_else(|| "banner".into())),
            text(
                input
                    .group_key
                    .clone()
                    .or_else(|| default_group_key(kind, id)),
            ),
            // A row born seen never counts.
            text(if input.seen { Some(iso(now)?) } else { None }),
        ];
        db.execute(
            "INSERT INTO notification_log
         (id, created_at, kind, title, body, target_kind, target_id, target_url, source, dedupe_key, group_key, seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                row[0], row[1], row[2], row[3], row[4], row[5], row[6], row[7], row[8],
                input.dedupe_key, row[9], row[10],
            ],
        )?;
        enforce_retention(db, env, now);
        Ok(Some(to_row(row)))
    };
    run().unwrap_or_else(|e| {
        env.warn(&format!("[notification-log] insert failed: {e}"));
        None
    })
}

fn enforce_retention(db: &Connection, env: &dyn Env, now: i64) {
    let run = || -> Result<()> {
        let oldest = iso(now.saturating_sub(MAX_AGE_DAYS * 86_400_000))?;
        db.execute(
            "DELETE FROM notification_log WHERE created_at < ?",
            [oldest],
        )?;
        let count: i64 = db.query_row("SELECT COUNT(*) AS c FROM notification_log", [], |r| {
            r.get(0)
        })?;
        if count > MAX_ROWS {
            db.execute(
                "DELETE FROM notification_log WHERE id IN (
         SELECT id FROM notification_log ORDER BY created_at ASC, rowid ASC LIMIT ?
       )",
                [count - MAX_ROWS],
            )?;
        }
        Ok(())
    };
    if let Err(e) = run() {
        env.warn(&format!("[notification-log] retention failed: {e}"));
    }
}

/// The last rows, newest first. `before` pages backwards.
pub fn list_notifications(
    db: &Connection,
    env: &dyn Env,
    limit: Option<f64>,
    before: Option<&str>,
) -> Vec<Notification> {
    let run = || -> Result<Vec<Notification>> {
        let limit = limit.unwrap_or(PAGE_SIZE);
        let limit = if limit.is_nan() {
            limit
        } else {
            limit.clamp(1.0, 200.0)
        };
        let before = non_empty(before);
        let filter = if before.is_some() {
            "WHERE created_at < ?1"
        } else {
            ""
        };
        let mut statement = db.prepare(&format!(
            "SELECT {COLUMNS} FROM notification_log {filter} ORDER BY created_at DESC, rowid DESC LIMIT ?2"
        ))?;
        if let Some(before) = before {
            statement.raw_bind_parameter(1, before)?;
        }
        statement.raw_bind_parameter(2, limit)?;
        let mut rows = statement.raw_query();
        let mut out = Vec::new();
        while let Some(r) = rows.next()? {
            let mut values: [Value; 11] = std::array::from_fn(|_| Value::Null);
            for (i, v) in values.iter_mut().enumerate() {
                *v = r.get(i)?;
            }
            out.push(to_row(values));
        }
        Ok(out)
    };
    run().unwrap_or_else(|e| {
        env.warn(&format!("[notification-log] list failed: {e}"));
        Vec::new()
    })
}

/// Marks seen every notification of one target. How many rows changed.
pub fn mark_target_notifications_seen(
    db: &Connection,
    env: &dyn Env,
    target_kind: &str,
    target_id: &str,
    now: i64,
) -> usize {
    let Some(group) = default_group_key(Some(target_kind), Some(target_id)) else {
        return 0;
    };
    let run = || -> Result<usize> {
        Ok(db.execute(
            "UPDATE notification_log SET seen_at = ? WHERE seen_at IS NULL AND group_key = ?",
            params![iso(now)?, group],
        )?)
    };
    run().unwrap_or_else(|e| {
        env.warn(&format!("[notification-log] mark target seen failed: {e}"));
        0
    })
}

/// Marks seen the rows of one subject, optionally only those written before
/// `before`.
pub fn mark_group_notifications_seen(
    db: &Connection,
    env: &dyn Env,
    group_key: &str,
    before: Option<&str>,
    now: i64,
) -> usize {
    if group_key.is_empty() {
        return 0;
    }
    let run = || -> Result<usize> {
        let at = iso(now)?;
        Ok(match non_empty(before) {
            Some(before) => db.execute(
                "UPDATE notification_log SET seen_at = ? WHERE seen_at IS NULL AND group_key = ? AND created_at < ?",
                params![at, group_key, before],
            )?,
            None => db.execute(
                "UPDATE notification_log SET seen_at = ? WHERE seen_at IS NULL AND group_key = ?",
                params![at, group_key],
            )?,
        })
    };
    run().unwrap_or_else(|e| {
        env.warn(&format!("[notification-log] mark group seen failed: {e}"));
        0
    })
}

/// Rewrites title and body of the rows with this dedupe key. Whether any was.
pub fn update_notification_by_dedupe_key(
    db: &Connection,
    env: &dyn Env,
    dedupe_key: &str,
    title: &str,
    body: Option<&str>,
) -> bool {
    let changed = db.execute(
        "UPDATE notification_log SET title = ?, body = ? WHERE dedupe_key = ?",
        params![title, body.unwrap_or(""), dedupe_key],
    );
    match changed {
        Ok(n) => n > 0,
        Err(e) => {
            let e = Error::from(e);
            env.warn(&format!("[notification-log] update failed: {e}"));
            false
        }
    }
}

/// The unseen subjects: a row's group key, or its id when it has none. The count
/// of the TypeScript snapshot is the length.
pub fn unseen_snapshot(db: &Connection, env: &dyn Env) -> Vec<Value> {
    let run = || -> Result<Vec<Value>> {
        let mut statement = db.prepare(
            "SELECT DISTINCT COALESCE(group_key, id) AS k FROM notification_log WHERE seen_at IS NULL",
        )?;
        let rows = statement.query_map([], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    };
    run().unwrap_or_else(|e| {
        env.warn(&format!("[notification-log] unseen snapshot failed: {e}"));
        Vec::new()
    })
}
