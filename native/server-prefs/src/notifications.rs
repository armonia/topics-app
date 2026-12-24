//! `GET /api/notifications` (`server/db/notification-log.ts`). Recording a row
//! and marking it seen go through the attention store, which lives in Bun.

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use crate::{db, js};

const PAGE_SIZE: f64 = 50.0;

const KINDS: [&str; 9] = ["task-review", "task-parked", "chat-message", "chat-error", "session", "terminal", "approval", "system", "other"];

const COLUMNS: &str = "id, created_at, kind, title, body, target_kind, target_id, target_url, source, group_key, seen_at";

fn view(r: Vec<Value>) -> Value {
    let one_of = |value: &Value, allowed: &[&str]| value.as_str().filter(|v| allowed.contains(v)).map(str::to_string);
    let body = if r[4].is_null() { Value::from("") } else { r[4].clone() };
    json!({
        "id": r[0],
        "createdAt": r[1],
        "kind": one_of(&r[2], &KINDS).unwrap_or_else(|| "other".into()),
        "title": r[3],
        "body": body,
        "targetKind": one_of(&r[5], &["task", "topic"]),
        "targetId": r[6],
        "targetUrl": r[7],
        "source": if r[8] == "push" { "push" } else { "banner" },
        "groupKey": r[9],
        "seenAt": r[10],
    })
}

/// The latest rows, newest first, and the subjects still unseen.
pub fn list(db: &Connection, limit: Option<&str>, before: Option<&str>) -> rusqlite::Result<Value> {
    let asked = js::parse_int(limit.filter(|s| !s.is_empty()).unwrap_or("0"));
    let asked = if asked == 0.0 || asked.is_nan() { PAGE_SIZE } else { asked };
    let limit = asked.clamp(1.0, 200.0) as i64;
    // The columns are named, so their places do not depend on the migrations' order.
    let rows = match before.filter(|s| !s.is_empty()) {
        Some(before) => db::rows(db, &format!("SELECT {COLUMNS} FROM notification_log WHERE created_at < ? ORDER BY created_at DESC LIMIT ?"), params![before, limit])?,
        None => db::rows(db, &format!("SELECT {COLUMNS} FROM notification_log ORDER BY created_at DESC LIMIT ?"), params![limit])?,
    };
    let keys: Vec<Value> = db::rows(db, "SELECT DISTINCT COALESCE(group_key, id) AS k FROM notification_log WHERE seen_at IS NULL", [])?
        .into_iter()
        .filter_map(|mut r| r.pop())
        .collect();
    let rows: Vec<Value> = rows.into_iter().map(view).collect();
    Ok(json!({ "rows": rows, "unseen": keys.len(), "unseenKeys": keys }))
}
