//! The writes of `server/routes/ui-state.ts`: what is cleaned before a value is
//! stored, and the compare-and-swap that stores it. Used when this process is
//! the one writer of `ui_state`.

use std::collections::HashMap;
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{Map, Value};
use topics_server_core::pane_marks;

use crate::js;

/// Cap on one value, and on a whole bulk body, in UTF-16 units.
pub const MAX_UI_STATE_BYTES: usize = 256 * 1024;
pub const SETTINGS_KEY: &str = "settings";
pub const PANE_STORE_KEY: &str = "pane-store-v2";

const PANE_PREFIX: &str = "project:";
/// The app preferences that stay on the device that wrote them.
const DEVICE_LOCAL_SETTINGS: [&str; 2] = ["sidebarWidth", "sidebarCollapsed"];

/// What `value.length` is for the text that gets stored.
pub fn js_length(text: &str) -> usize {
    text.encode_utf16().count()
}

fn without_scroll(pane: &mut Value) {
    if let Some(map) = pane.as_object_mut() {
        map.shift_remove("scrollOffset");
    }
}

fn clean_panes(holder: &mut Value) {
    if let Some(panes) = holder.get_mut("panes").and_then(Value::as_object_mut) {
        panes.values_mut().for_each(without_scroll);
    }
}

/// `stripDeviceLocalFields`: only the places a scroll offset is known to sit.
pub fn strip_device_local(mut payload: Value, key: &str) -> Value {
    let Some(map) = payload.as_object_mut() else { return payload };
    if key == SETTINGS_KEY {
        for field in DEVICE_LOCAL_SETTINGS {
            map.shift_remove(field);
        }
        return payload;
    }
    if let Some(panes) = map.get_mut("panes").and_then(Value::as_object_mut) {
        panes.values_mut().for_each(without_scroll);
    }
    if let Some(projects) = map.get_mut("projects").and_then(Value::as_object_mut) {
        projects.values_mut().for_each(clean_panes);
    }
    if let Some(stack) = map.get_mut("closedStack").and_then(Value::as_array_mut) {
        for record in stack {
            if let Some(pane) = record.get_mut("pane") {
                without_scroll(pane);
            }
        }
    }
    payload
}

/// The other name of a folder that is a link, or that moved under `~/Projects`.
fn twin_of(path: &str, home: &Path) -> Option<String> {
    let at = Path::new(path);
    if at.exists() {
        if !std::fs::symlink_metadata(at).ok()?.file_type().is_symlink() {
            return None;
        }
        let real = std::fs::canonicalize(at).ok()?.to_string_lossy().into_owned();
        return (real != path).then_some(real);
    }
    let moved = home.join("Projects").join(at.file_name()?);
    let moved_text = moved.to_string_lossy().into_owned();
    (moved_text != path && moved.exists()).then_some(moved_text)
}

fn collect(text: &str, home: &Path, ids: &mut HashMap<String, String>, order: &mut Vec<String>) {
    if ids.contains_key(text) {
        return;
    }
    let found = match text.strip_prefix(PANE_PREFIX) {
        Some(encoded) => js::decode_uri_component(encoded)
            .and_then(|path| twin_of(&path, home))
            .map(|twin| format!("{PANE_PREFIX}{}", js::encode_uri_component(&twin))),
        None if Path::new(text).is_absolute() => twin_of(text, home),
        None => None,
    };
    if let Some(found) = found {
        order.push(text.to_string());
        ids.insert(text.to_string(), found);
    }
}

fn visit(value: &Value, home: &Path, ids: &mut HashMap<String, String>, order: &mut Vec<String>) {
    match value {
        Value::String(text) => collect(text, home, ids, order),
        Value::Array(items) => items.iter().for_each(|item| visit(item, home, ids, order)),
        Value::Object(map) => {
            for (key, item) in js::entries(map) {
                collect(key, home, ids, order);
                visit(item, home, ids, order);
            }
        }
        _ => {}
    }
}

fn rewrite(value: &Value, ids: &HashMap<String, String>) -> Value {
    match value {
        Value::String(text) => Value::from(ids.get(text).unwrap_or(text).as_str()),
        Value::Array(items) => {
            let mut out: Vec<Value> = items.iter().map(|item| rewrite(item, ids)).collect();
            if out.iter().all(Value::is_string) {
                let mut seen = std::collections::HashSet::new();
                out.retain(|v| seen.insert(v.as_str().unwrap_or_default().to_string()));
            }
            Value::Array(out)
        }
        Value::Object(map) => {
            let mut out = Map::new();
            // Canonical keys first: the old name takes a slot only when it is free.
            for (key, item) in js::entries(map) {
                if !ids.contains_key(key) {
                    out.insert(key.clone(), rewrite(item, ids));
                }
            }
            for (key, item) in js::entries(map) {
                if let Some(new_key) = ids.get(key) {
                    if !out.contains_key(new_key) {
                        out.insert(new_key.clone(), rewrite(item, ids));
                    }
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// `dropVanishedProjectPanes`: a project pane named through a link or an old
/// folder is renamed, and the old pane is marked closed so that clients converge.
pub fn drop_vanished_project_panes(payload: Value, key: &str, home: &Path, now: i64) -> Value {
    if key != PANE_STORE_KEY || !(payload.is_object() || payload.is_array()) {
        return payload;
    }
    let (mut ids, mut order) = (HashMap::new(), Vec::new());
    visit(&payload, home, &mut ids, &mut order);
    if ids.is_empty() {
        return payload;
    }
    let mut out = rewrite(&payload, &ids);
    let Some(map) = out.as_object_mut() else { return out };
    for marks in ["tombstones", "tombstoneSeqs", "tombstoneArchived"] {
        if let Some(kept) = payload.get(marks).filter(|v| v.is_object()) {
            map.insert(marks.into(), kept.clone());
        }
    }
    if payload.get("tombstones").is_some_and(Value::is_object) {
        for old in order.iter().filter(|id| id.starts_with(PANE_PREFIX)) {
            // Already closed and not open again: its marker stays as it is.
            if payload["tombstones"].get(old).is_none() || is_open_pane(&payload, old) {
                pane_marks::mark_closed(map, old, now);
            }
        }
    }
    out
}

/// True when `id` is a pane of the snapshot, or a tab one of its groups lists.
fn is_open_pane(snapshot: &Value, id: &str) -> bool {
    let listed = |group: &Value| group["paneIds"].as_array().is_some_and(|ids| ids.iter().any(|v| v.as_str() == Some(id)));
    snapshot["panes"].get(id).is_some() || snapshot["groups"].as_object().is_some_and(|groups| groups.values().any(listed))
}

/// The current value of a key, parsed. `Null` when absent or unreadable.
pub fn read_value(db: &Connection, key: &str) -> rusqlite::Result<Value> {
    let stored: Option<Option<String>> = db.query_row("SELECT value FROM ui_state WHERE key = ?", [key], |r| r.get(0)).optional()?;
    Ok(stored.flatten().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null))
}

const UPSERT: &str = "INSERT INTO ui_state (key, value, payload_version, server_seq, updated_at)
     VALUES (?, ?, 2, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       payload_version = 2,
       server_seq = excluded.server_seq,
       updated_at = datetime('now')";

fn max_seq(db: &Connection) -> rusqlite::Result<i64> {
    db.query_row("SELECT COALESCE(MAX(server_seq), 0) FROM ui_state", [], |r| r.get(0))
}

/// Runs `change` inside `BEGIN IMMEDIATE`: sequences stay distinct and monotonic.
fn immediate<T>(db: &Connection, change: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> rusqlite::Result<T> {
    db.execute_batch("BEGIN IMMEDIATE")?;
    match change(db).and_then(|done| db.execute_batch("COMMIT").map(|()| done)) {
        Ok(done) => Ok(done),
        Err(error) => {
            let _ = db.execute_batch("ROLLBACK");
            Err(error)
        }
    }
}

#[derive(Debug, PartialEq)]
pub enum Put {
    /// Stored under this sequence; `previous` is the pane store before it.
    Written { server_seq: i64, previous: Value },
    /// The row moved since `base`: nothing was written.
    Stale { server_seq: i64 },
}

/// One key. `base` is the sequence the writer last saw (an absent row reads as 0).
pub fn put(db: &Connection, key: &str, value: &str, base: Option<i64>) -> rusqlite::Result<Put> {
    immediate(db, |db| {
        let previous = if key == PANE_STORE_KEY { read_value(db, key)? } else { Value::Null };
        if let Some(base) = base {
            let current: Option<Option<i64>> = db.query_row("SELECT server_seq FROM ui_state WHERE key = ?", [key], |r| r.get(0)).optional()?;
            let current = current.flatten().unwrap_or(0);
            if current != base {
                return Ok(Put::Stale { server_seq: current });
            }
        }
        let server_seq = max_seq(db)? + 1;
        let dated = pane_marks::dated_text(key, value, server_seq);
        db.execute(UPSERT, params![key, dated.as_deref().unwrap_or(value), server_seq])?;
        Ok(Put::Written { server_seq, previous })
    })
}

/// Several keys in one transaction: their sequences, and the pane store before.
pub fn put_many(db: &Connection, rows: &[(String, String)]) -> rusqlite::Result<(Vec<i64>, Value)> {
    immediate(db, |db| {
        let previous = if rows.iter().any(|(k, _)| k == PANE_STORE_KEY) { read_value(db, PANE_STORE_KEY)? } else { Value::Null };
        let current = max_seq(db)?;
        let mut sequences = Vec::with_capacity(rows.len());
        for (i, (key, value)) in rows.iter().enumerate() {
            let server_seq = current + i as i64 + 1;
            let dated = pane_marks::dated_text(key, value, server_seq);
            db.execute(UPSERT, params![key, dated.as_deref().unwrap_or(value), server_seq])?;
            sequences.push(server_seq);
        }
        Ok((sequences, previous))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn table() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT, payload_version INTEGER, server_seq INTEGER, updated_at TEXT)").unwrap();
        db
    }

    #[test]
    fn a_stale_base_writes_nothing_and_sequences_grow() {
        let db = table();
        assert_eq!(put(&db, "a", "1", Some(0)).unwrap(), Put::Written { server_seq: 1, previous: Value::Null });
        assert_eq!(put(&db, "a", "2", Some(0)).unwrap(), Put::Stale { server_seq: 1 });
        assert_eq!(put_many(&db, &[("b".into(), "{}".into()), ("a".into(), "3".into())]).unwrap().0, vec![2, 3]);
        assert_eq!(read_value(&db, "a").unwrap(), json!(3));
        put(&db, PANE_STORE_KEY, r#"{"tombstones":{"x":1}}"#, None).unwrap();
        assert_eq!(read_value(&db, PANE_STORE_KEY).unwrap()["tombstoneSeqs"], json!({ "x": 4 }));
    }

    /// @covers APPSET-02
    #[test]
    fn scroll_offsets_and_sidebar_geometry_are_not_stored() {
        let stored = strip_device_local(json!({ "panes": { "a": { "scrollOffset": 1, "k": 2 } }, "closedStack": [{ "scrollOffset": 3, "pane": { "scrollOffset": 4 } }] }), "x");
        assert_eq!(stored, json!({ "panes": { "a": { "k": 2 } }, "closedStack": [{ "scrollOffset": 3, "pane": {} }] }));
        assert_eq!(strip_device_local(json!({ "sidebarWidth": 1, "theme": "d" }), "settings"), json!({ "theme": "d" }));
    }

    #[cfg(unix)]
    #[test]
    fn a_pane_of_a_moved_folder_is_renamed_and_the_old_one_closed() {
        let home = std::env::temp_dir().join(format!("prefs-moved-{}", std::process::id()));
        std::fs::create_dir_all(home.join("Projects/thing")).unwrap();
        let (old, new) = ("/gone/thing".to_string(), home.join("Projects/thing").display().to_string());
        let id = |p: &str| format!("project:{}", js::encode_uri_component(p));
        let got = drop_vanished_project_panes(json!({ "panes": { id(&old): {} }, "groups": [id(&old), id(&new)], "tombstones": {} }), PANE_STORE_KEY, &home, 7);
        assert_eq!(got["groups"], json!([id(&new)]));
        assert_eq!(got["tombstones"][id(&old)], 7);
        assert!(got["panes"].get(id(&new)).is_some());
        // Closed once and only remembered: the old marker stays. Open again: a new one.
        let row = |tabs: Value| json!({ "groups": { "g": { "paneIds": tabs } }, "tombstones": { id(&old): 1 }, "tombstoneSeqs": { id(&old): 3 } });
        let quiet = drop_vanished_project_panes(row(json!([id(&new)])), PANE_STORE_KEY, &home, 7);
        assert_eq!((&quiet["tombstones"][id(&old)], &quiet["tombstoneSeqs"][id(&old)]), (&json!(1), &json!(3)));
        let again = drop_vanished_project_panes(row(json!([id(&old)])), PANE_STORE_KEY, &home, 7);
        assert_eq!((&again["tombstones"][id(&old)], &again["tombstoneSeqs"]), (&json!(7), &json!({})));
        std::fs::remove_dir_all(home).unwrap();
    }
}
