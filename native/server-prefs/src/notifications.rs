//! `server/db/notification-log.ts`: the one writer and reader of
//! `notification_log`. Whoever else records or marks a row (the attention
//! store) calls these.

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

const DEDUPE_MS: i64 = 10_000;
const MAX_ROWS: i64 = 500;
const MAX_AGE_DAYS: i64 = 30;

/// A new row of the log. `group_key`, when absent, is the target.
#[derive(Debug, Default, Clone)]
pub struct Input {
    pub kind: String,
    pub title: String,
    pub body: String,
    pub target_kind: Option<String>,
    pub target_id: Option<String>,
    pub dedupe_key: String,
    pub group_key: Option<String>,
    pub source: String,
    /// Born seen: the chat was in front of the person.
    pub seen: bool,
}

fn group_of(kind: Option<&str>, id: Option<&str>) -> Option<String> {
    Some(format!("{}:{}", kind.filter(|k| !k.is_empty())?, id.filter(|i| !i.is_empty())?))
}

fn iso(ms: i64) -> String {
    js::iso(ms as f64).unwrap_or_default()
}

/// Writes a row and enforces the cap and the age. `None`: a duplicate within
/// the window. `id` is the caller's random one.
pub fn record(db: &Connection, input: &Input, id: &str, now: i64) -> rusqlite::Result<Option<Value>> {
    let dupe = db::rows(db, "SELECT id FROM notification_log WHERE dedupe_key = ? AND created_at > ? LIMIT 1", params![input.dedupe_key, iso(now - DEDUPE_MS)])?;
    if !dupe.is_empty() {
        return Ok(None);
    }
    let target_url = match (input.target_kind.as_deref().filter(|k| !k.is_empty()), input.target_id.as_deref().filter(|i| !i.is_empty())) {
        (Some("task"), Some(id)) => Some(format!("/task/{id}")),
        (Some(_), Some(id)) => Some(format!("/topic/{id}")),
        _ => None,
    };
    let group = input.group_key.clone().or_else(|| group_of(input.target_kind.as_deref(), input.target_id.as_deref()));
    let created = iso(now);
    let seen = input.seen.then(|| created.clone());
    db.execute(
        "INSERT INTO notification_log (id, created_at, kind, title, body, target_kind, target_id, target_url, source, dedupe_key, group_key, seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![id, created, input.kind, input.title, input.body, input.target_kind, input.target_id, target_url, input.source, input.dedupe_key, group, seen],
    )?;
    if let Err(error) = retain(db, now) {
        eprintln!("[notification-log] retention failed: {error}");
    }
    let row = db::rows(db, &format!("SELECT {COLUMNS} FROM notification_log WHERE id = ?"), [id])?.pop();
    Ok(row.map(view))
}

fn retain(db: &Connection, now: i64) -> rusqlite::Result<()> {
    db.execute("DELETE FROM notification_log WHERE created_at < ?", [iso(now - MAX_AGE_DAYS * 86_400_000)])?;
    let count: i64 = db.query_row("SELECT COUNT(*) FROM notification_log", [], |r| r.get(0))?;
    if count > MAX_ROWS {
        db.execute("DELETE FROM notification_log WHERE id IN (SELECT id FROM notification_log ORDER BY created_at ASC, rowid ASC LIMIT ?)", [count - MAX_ROWS])?;
    }
    Ok(())
}

/// The unseen subjects: a row's group, or its id when it has none.
pub fn unseen_keys(db: &Connection) -> rusqlite::Result<Vec<Value>> {
    Ok(db::rows(db, "SELECT DISTINCT COALESCE(group_key, id) AS k FROM notification_log WHERE seen_at IS NULL", [])?.into_iter().filter_map(|mut r| r.pop()).collect())
}

/// The rows of one group seen, optionally only those written before `before`.
pub fn mark_group_seen(db: &Connection, group_key: &str, before: Option<&str>, now: i64) -> rusqlite::Result<usize> {
    if group_key.is_empty() {
        return Ok(0);
    }
    match before {
        Some(before) => db.execute("UPDATE notification_log SET seen_at = ? WHERE seen_at IS NULL AND group_key = ? AND created_at < ?", params![iso(now), group_key, before]),
        None => db.execute("UPDATE notification_log SET seen_at = ? WHERE seen_at IS NULL AND group_key = ?", params![iso(now), group_key]),
    }
}

/// Every row of one target (a topic, a task) seen.
pub fn mark_target_seen(db: &Connection, target_kind: &str, target_id: &str, now: i64) -> rusqlite::Result<usize> {
    match group_of(Some(target_kind), Some(target_id)) {
        Some(group) => mark_group_seen(db, &group, None, now),
        None => Ok(0),
    }
}

/// Rewrites a row already written, found by its dedupe key.
pub fn update_by_dedupe_key(db: &Connection, dedupe_key: &str, title: &str, body: Option<&str>) -> rusqlite::Result<bool> {
    Ok(db.execute("UPDATE notification_log SET title = ?, body = ? WHERE dedupe_key = ?", params![title, body.unwrap_or(""), dedupe_key])? > 0)
}

/// The latest rows, newest first, and the subjects still unseen.
pub fn list(db: &Connection, limit: Option<&str>, before: Option<&str>) -> rusqlite::Result<Value> {
    let asked = js::parse_int(limit.filter(|s| !s.is_empty()).unwrap_or("0"));
    let asked = if asked == 0.0 || asked.is_nan() { PAGE_SIZE } else { asked };
    let limit = asked.clamp(1.0, 200.0) as i64;
    // Two rows of one millisecond: the one written later comes first.
    // The columns are named, so their places do not depend on the migrations' order.
    let rows = match before.filter(|s| !s.is_empty()) {
        Some(before) => db::rows(db, &format!("SELECT {COLUMNS} FROM notification_log WHERE created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT ?"), params![before, limit])?,
        None => db::rows(db, &format!("SELECT {COLUMNS} FROM notification_log ORDER BY created_at DESC, rowid DESC LIMIT ?"), params![limit])?,
    };
    let keys = unseen_keys(db)?;
    let rows: Vec<Value> = rows.into_iter().map(view).collect();
    Ok(json!({ "rows": rows, "unseen": keys.len(), "unseenKeys": keys }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_duplicate_within_ten_seconds_is_not_recorded_and_a_group_is_seen_at_once() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE notification_log (id TEXT, created_at TEXT, kind TEXT, title TEXT, body TEXT, target_kind TEXT, target_id TEXT, target_url TEXT, source TEXT, dedupe_key TEXT, group_key TEXT, seen_at TEXT)").unwrap();
        let input = Input { kind: "other".into(), title: "t".into(), target_kind: Some("topic".into()), target_id: Some("a".into()), dedupe_key: "k".into(), source: "banner".into(), ..Input::default() };
        let row = record(&db, &input, "1", 1_767_000_000_000).unwrap().unwrap();
        assert_eq!((row["targetUrl"].as_str(), row["groupKey"].as_str()), (Some("/topic/a"), Some("topic:a")));
        assert_eq!(record(&db, &input, "2", 1_767_000_005_000).unwrap(), None);
        assert!(record(&db, &input, "3", 1_767_000_011_000).unwrap().is_some());
        assert_eq!(unseen_keys(&db).unwrap(), vec![Value::from("topic:a")]);
        assert_eq!(mark_target_seen(&db, "topic", "a", 1_767_000_012_000).unwrap(), 2);
        assert!(unseen_keys(&db).unwrap().is_empty());
    }

    /// Without the order of writing the index answers, and it puts the older first.
    #[test]
    fn two_rows_of_one_millisecond_are_listed_newest_first() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE notification_log (id TEXT PRIMARY KEY, created_at TEXT, kind TEXT, title TEXT, body TEXT, target_kind TEXT, target_id TEXT, target_url TEXT, source TEXT, dedupe_key TEXT, group_key TEXT, seen_at TEXT);
             CREATE INDEX idx_notification_log_created ON notification_log(created_at DESC);",
        )
        .unwrap();
        for id in ["b", "c", "a"] {
            let input = Input { kind: "other".into(), title: id.into(), dedupe_key: id.into(), source: "banner".into(), ..Input::default() };
            record(&db, &input, id, 1_767_000_000_000).unwrap().unwrap();
        }
        let titles = |before: Option<&str>| {
            let page = list(&db, Some("2"), before).unwrap();
            page["rows"].as_array().unwrap().iter().map(|r| r["title"].as_str().unwrap().to_owned()).collect::<Vec<_>>()
        };
        assert_eq!(titles(None), ["a", "c"]);
        assert_eq!(titles(Some("2027-01-01T00:00:00.000Z")), ["a", "c"]);
    }
}
