//! The reads of `server/routes/ui-state.ts`, canonical project panes included
//! (`server/lib/canonical-pane-state.ts`). `ui_state` has many writers in Bun:
//! every write stays there.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use rusqlite::{params, Connection};
use serde_json::{json, Map, Value};

use crate::{db, js};

const PANE_STORE_KEY: &str = "pane-store-v2";
use topics_server_shared::shared::project_keys::PROJECT_PANES_PREFIX;
const PANE_PREFIX: &str = "project:";
const TOMBSTONE_KEYS: [&str; 3] = ["tombstones", "tombstoneSeqs", "tombstoneArchived"];

/// Why there is no answer: Bun gives it. A stored value this parser rejects may
/// still be one JavaScript reads, and a row without its sequence is Bun's error.
#[derive(Debug)]
pub struct NotOurs;

/// How a stored row is read: `Front` gives up on what it is not sure of (Bun
/// answers), `Bun` reads as Bun does when there is nobody to hand over to.
#[derive(Clone, Copy, PartialEq)]
enum Reading {
    Front,
    Bun,
}

impl From<rusqlite::Error> for NotOurs {
    fn from(_: rusqlite::Error) -> Self {
        NotOurs
    }
}

/// `server/lib/canonical-project-path.ts`: the directory a path resolves to.
pub fn canonical_path(path: &str, home: &Path) -> String {
    let raw = js::trim(path);
    if raw.is_empty() {
        return String::new();
    }
    let expanded = match raw.strip_prefix("~/") {
        Some(rest) => home.join(rest.trim_start_matches('/')).to_string_lossy().into_owned(),
        None if raw == "~" => home.to_string_lossy().into_owned(),
        None => raw.to_string(),
    };
    let trimmed = expanded.trim_end_matches('/');
    let absolute = if trimmed.is_empty() { "/" } else { trimmed };
    match std::fs::canonicalize(absolute) {
        Ok(real) => {
            let real = real.to_string_lossy().into_owned();
            // Windows answers with the verbatim prefix, which Node does not.
            match real.strip_prefix(r"\\?\UNC\") {
                Some(share) => format!(r"\\{share}"),
                None => real.strip_prefix(r"\\?\").unwrap_or(&real).to_string(),
            }
        }
        Err(_) => absolute.to_string(),
    }
}

/// djb2 over UTF-16 units, base 36: the twin of `shared/project-keys.ts`.
fn project_panes_key(path: &str) -> String {
    let hash = path.encode_utf16().fold(0i32, |hash, unit| (hash.wrapping_shl(5).wrapping_sub(hash)).wrapping_add(i32::from(unit)));
    let mut rest = i64::from(hash).unsigned_abs();
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit((rest % 36) as u32, 36).unwrap_or('0'));
        rest /= 36;
        if rest == 0 {
            break;
        }
    }
    format!("{PROJECT_PANES_PREFIX}{}", digits.iter().rev().collect::<String>())
}

fn pane_id(path: &str) -> String {
    format!("{PANE_PREFIX}{}", js::encode_uri_component(path))
}

fn rewrite(value: &Value, remap: &HashMap<String, String>) -> Value {
    match value {
        Value::String(s) => Value::from(remap.get(s).unwrap_or(s).as_str()),
        Value::Array(items) => {
            let mut out: Vec<Value> = items.iter().map(|item| rewrite(item, remap)).collect();
            // A tab strip listing raw and canonical side by side now lists one id twice.
            if out.iter().all(Value::is_string) {
                let mut seen = HashSet::new();
                out.retain(|v| seen.insert(v.as_str().unwrap_or_default().to_string()));
            }
            Value::Array(out)
        }
        Value::Object(map) => {
            let mut out = Map::new();
            // Canonical keys first: the raw twin takes a slot only when it is still free.
            for (key, item) in js::entries(map) {
                if !remap.contains_key(key) {
                    out.insert(key.clone(), rewrite(item, remap));
                }
            }
            for (key, item) in js::entries(map) {
                if let Some(new_key) = remap.get(key) {
                    if !out.contains_key(new_key) {
                        out.insert(new_key.clone(), rewrite(item, remap));
                    }
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// The snapshot with every project pane named by its canonical folder, and the
/// per-project keys that must follow it.
fn canonical_snapshot(value: Value, home: &Path, now: i64) -> (Value, Vec<(String, String)>) {
    let Some(panes) = value.as_object().and_then(|o| o.get("panes")).and_then(Value::as_object) else {
        return (value, Vec::new());
    };
    let mut pairs: Vec<(String, String)> = Vec::new();
    let mut remap = HashMap::new();
    for (id, _) in js::entries(panes) {
        let Some(raw) = id.strip_prefix(PANE_PREFIX).and_then(js::decode_uri_component) else { continue };
        let canon = canonical_path(&raw, home);
        if canon.is_empty() || canon == raw {
            continue;
        }
        remap.insert(id.clone(), pane_id(&canon));
        remap.insert(raw.clone(), canon.clone());
        pairs.push((raw, canon));
    }
    let Value::Object(source) = &value else { return (value, Vec::new()) };
    if pairs.is_empty() {
        return (value, Vec::new());
    }
    let mut out: Map<String, Value> = js::entries(source)
        .into_iter()
        .map(|(key, item)| (key.clone(), if TOMBSTONE_KEYS.contains(&key.as_str()) { item.clone() } else { rewrite(item, &remap) }))
        .collect();

    // A pane lives in one group.
    if let Some(Value::Object(groups)) = out.get_mut("groups") {
        let canonical: HashSet<String> = pairs.iter().map(|p| pane_id(&p.1)).collect();
        let mut claimed = HashSet::new();
        for group in groups.values_mut() {
            if let Some(ids) = group.get_mut("paneIds").and_then(Value::as_array_mut) {
                ids.retain(|id| match id.as_str() {
                    Some(id) if canonical.contains(id) => claimed.insert(id.to_string()),
                    _ => true,
                });
            }
        }
    }

    let mut tombstones = out.get("tombstones").and_then(Value::as_object).cloned().unwrap_or_default();
    for (raw, _) in &pairs {
        tombstones.entry(pane_id(raw)).or_insert_with(|| json!({ "at": now, "seq": 0 }));
    }
    out.insert("tombstones".into(), Value::Object(tombstones));

    let mut renames: Vec<(String, String)> = Vec::new();
    for (raw, canon) in &pairs {
        let (from, to) = (project_panes_key(raw), project_panes_key(canon));
        if from != to && !renames.iter().any(|r| r.0 == from) {
            renames.push((from, to));
        }
    }
    (Value::Object(out), renames)
}

fn parse(value: &Value, reading: Reading) -> Result<Value, NotOurs> {
    let parsed = value.as_str().and_then(|raw| serde_json::from_str(raw).ok());
    match (parsed, reading) {
        (Some(parsed), _) => Ok(parsed),
        // `parseStoredValue`: what does not parse is served as it is.
        (None, Reading::Bun) => Ok(value.clone()),
        (None, Reading::Front) => Err(NotOurs),
    }
}

/// `GET /api/ui-state`: every key that opens with `prefix` (`?prefix=`; empty is all of them).
pub fn all(db: &Connection, prefix: &str, home: &Path, now: i64) -> Result<Value, NotOurs> {
    envelope(db, SELECT_PREFIXED, &[prefix.to_string()], home, now, Reading::Front)
}

const SELECT_PREFIXED: &str = "SELECT key, value, payload_version, server_seq FROM ui_state WHERE substr(key, 1, length(?1)) = ?1";

/// The message of Bun's 500 for a row without its version or sequence.
pub const MISSING_VERSION: &str = "migration 012 not applied: payload_version column missing. Run `bun run db:migrate`.";

/// `GET /api/ui-state` without Bun. `Err` is the 500 of `assertMigration012`.
pub fn all_served(db: &Connection, prefix: &str, home: &Path, now: i64) -> Result<Value, NotOurs> {
    envelope(db, SELECT_PREFIXED, &[prefix.to_string()], home, now, Reading::Bun)
}

/// Rows the `ui-state:init` frame leaves out: one per task or topic, or a dev
/// probe's result, each read back by its own GET.
pub const INIT_EXCLUDED_PREFIXES: [&str; 7] = [
    "task-browser-tabs:",
    "task-browser-layout:",
    "topic-browser:",
    "project-archive:",
    "dev-heap-probe-result",
    "dev-layout-probe-result",
    "dev-storage-probe-result",
];

/// `loadAllUiState`: the `{ data, meta }` a new socket receives. It never fails:
/// an unreadable table is an empty one.
pub fn init_envelope(db: &Connection, home: &Path, now: i64) -> Value {
    let filter = INIT_EXCLUDED_PREFIXES.iter().map(|_| "key NOT LIKE ?").collect::<Vec<_>>().join(" AND ");
    let params: Vec<String> = INIT_EXCLUDED_PREFIXES.iter().map(|p| format!("{p}%")).collect();
    let sql = format!("SELECT key, value, COALESCE(payload_version, 1), COALESCE(server_seq, 0) FROM ui_state WHERE {filter}");
    envelope(db, &sql, &params, home, now, Reading::Bun).unwrap_or_else(|_| json!({ "data": {}, "meta": {} }))
}

fn envelope(db: &Connection, sql: &str, params: &[String], home: &Path, now: i64, reading: Reading) -> Result<Value, NotOurs> {
    let rows = db::rows(db, sql, rusqlite::params_from_iter(params))?;
    let mut data = Map::new();
    let mut meta = Map::new();
    for row in rows {
        if row[2].is_null() || row[3].is_null() {
            return Err(NotOurs);
        }
        let key = row[0].as_str().ok_or(NotOurs)?.to_string();
        data.insert(key.clone(), parse(&row[1], reading)?);
        meta.insert(key, json!({ "payload_version": row[2], "server_seq": row[3] }));
    }
    if let Some(store) = data.get(PANE_STORE_KEY).cloned() {
        let (value, renames) = canonical_snapshot(store, home, now);
        data.insert(PANE_STORE_KEY.into(), value);
        for (from, to) in renames {
            if !data.contains_key(&from) {
                continue;
            }
            if !data.contains_key(&to) {
                let moved = (data[&from].clone(), meta.get(&from).cloned().unwrap_or(Value::Null));
                data.insert(to.clone(), moved.0);
                meta.insert(to, moved.1);
            }
            data.shift_remove(&from);
            meta.shift_remove(&from);
        }
    }
    Ok(json!({ "data": data, "meta": meta }))
}

/// `GET /api/ui-state/:key`, the key already decoded. A key never written reads as null.
pub fn one(db: &Connection, key: &str, home: &Path, now: i64) -> Result<Value, NotOurs> {
    single(db, key, home, now, Reading::Front)
}

/// `GET /api/ui-state/:key` without Bun.
pub fn one_served(db: &Connection, key: &str, home: &Path, now: i64) -> Result<Value, NotOurs> {
    single(db, key, home, now, Reading::Bun)
}

fn single(db: &Connection, key: &str, home: &Path, now: i64, reading: Reading) -> Result<Value, NotOurs> {
    const SELECT: &str = "SELECT value, payload_version, server_seq FROM ui_state WHERE key = ?";
    let mut row = db::rows(db, SELECT, params![key])?.pop();
    if row.is_none() && key != PANE_STORE_KEY && key.starts_with(PROJECT_PANES_PREFIX) {
        // The client asks by the canonical name while the row still has the raw one.
        if let Some(store) = db::rows(db, SELECT, params![PANE_STORE_KEY])?.pop() {
            let renames = canonical_snapshot(parse(&store[0], reading)?, home, now).1;
            if let Some((from, _)) = renames.iter().find(|r| r.1 == key) {
                row = db::rows(db, SELECT, params![from])?.pop();
            }
        }
    }
    let Some(row) = row else { return Ok(Value::Null) };
    if row[1].is_null() || row[2].is_null() {
        return Err(NotOurs);
    }
    let value = parse(&row[0], reading)?;
    let value = if key == PANE_STORE_KEY { canonical_snapshot(value, home, now).0 } else { value };
    Ok(json!({ "value": value, "payload_version": row[1], "server_seq": row[2] }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_project_key_is_the_one_the_client_computes() {
        // Values of `projectPanesKey` in `shared/project-keys.ts`.
        assert_eq!(project_panes_key("/home/a/progetto è"), "topics-project-panes-1d9ln");
        assert_eq!(project_panes_key(""), "topics-project-panes-0");
    }

    #[cfg(unix)]
    #[test]
    fn a_pane_opened_through_a_link_is_served_canonical_once() {
        let root = std::env::temp_dir().join(format!("prefs-ui-{}", std::process::id()));
        std::fs::create_dir_all(root.join("real")).unwrap();
        let root = std::fs::canonicalize(root).unwrap();
        let _ = std::os::unix::fs::symlink(root.join("real"), root.join("link"));
        let (raw, canon) = (root.join("link").display().to_string(), root.join("real").display().to_string());
        let store = json!({ "panes": { pane_id(&raw): { "projectPath": raw }, pane_id(&canon): { "projectPath": canon } },
            "groups": { "a": { "paneIds": [pane_id(&canon)] }, "b": { "paneIds": [pane_id(&raw), "x"] } } });
        let (got, renames) = canonical_snapshot(store, Path::new("/nowhere"), 7);
        assert_eq!(got["panes"].as_object().map(Map::len), Some(1));
        assert_eq!(got["groups"]["b"]["paneIds"], json!(["x"]));
        assert_eq!(got["tombstones"][pane_id(&raw)], json!({ "at": 7, "seq": 0 }));
        assert_eq!(renames.len(), 1);
        std::fs::remove_dir_all(root).unwrap();
    }
}
