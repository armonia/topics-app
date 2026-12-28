//! The ui_state side of «Archive project» (PROJECT-16), the twin of
//! `server/routes/topics-project-archive.ts`: what the gesture takes away from
//! the records, and the note of it that «Restore project» reads back.

use std::collections::HashSet;

use serde_json::{json, Map, Value};
use topics_server_shared::shared::project_keys::{project_panes_key, PROJECT_PANES_PREFIX};

use super::{js, ui_state};
use crate::ports::TopicsPorts;

const PREFIX: &str = "project-archive:";
/// The parts of a tab record the gesture empties.
const TAB_FIELDS: [&str; 3] = ["nonChatPanes", "openChatTopicIds", "activeChatTopicId"];

/// For a folder with no `projects` row: the pins that would keep its row up.
pub struct UnpinContents {
    pub topic_ids: Vec<String>,
    pub pane_ids: Vec<String>,
}

/// What the gesture is about to close.
pub struct Closing<'a> {
    pub topic_ids: &'a [String],
    /// Chats whose browser window the purge may take away.
    pub window_ids: &'a [String],
    pub root: Option<&'a str>,
    /// What only the client knows; stored as it came.
    pub remember: Option<&'a Value>,
    pub unpin: Option<&'a UnpinContents>,
}

pub fn note_key(path: &str) -> String {
    format!("{PREFIX}{}", project_panes_key(path).trim_start_matches(PROJECT_PANES_PREFIX))
}

/// `canonicalProjectPath`: the directory a path resolves to, or the path itself.
fn canonical(ports: &dyn TopicsPorts, path: &str) -> String {
    let raw = js::trim(path);
    let expanded = match raw.strip_prefix("~/") {
        Some(rest) => ports.home_dir().join(rest.trim_start_matches('/')).to_string_lossy().into_owned(),
        None => raw.to_string(),
    };
    let trimmed = match expanded.trim_end_matches('/') {
        "" => "/",
        trimmed => trimmed,
    };
    match std::fs::canonicalize(trimmed) {
        Ok(real) => real.to_string_lossy().into_owned(),
        Err(_) => trimmed.to_string(),
    }
}

fn record_keys(ports: &dyn TopicsPorts, path: &str) -> Vec<String> {
    let mut keys = vec![project_panes_key(path)];
    let real = project_panes_key(&canonical(ports, path));
    if !keys.contains(&real) {
        keys.push(real);
    }
    keys
}

fn rows(ports: &dyn TopicsPorts) -> Result<Vec<(String, Value)>, String> {
    Ok(ports.ui_state_rows()?.into_iter().filter_map(|(key, raw)| serde_json::from_str(&raw).ok().map(|value| (key, value))).collect())
}

fn value_of<'a>(rows: &'a [(String, Value)], key: &str) -> Option<&'a Value> {
    rows.iter().find(|(k, _)| k == key).map(|(_, value)| value)
}

fn list(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn holds_tabs(record: &Value) -> bool {
    !list(&record["nonChatPanes"]).is_empty() || !list(&record["openChatTopicIds"]).is_empty()
}

/// Where the dropped pins are, record by record.
fn taken_pins(rows: &[(String, Value)], drop: &HashSet<String>) -> Map<String, Value> {
    let mut pins = Map::new();
    for (key, value) in rows.iter().filter(|(key, _)| !key.starts_with(PREFIX)) {
        let taken: Vec<Value> = list(&value["pinnedItems"])
            .iter()
            .enumerate()
            .filter(|(_, id)| id.as_str().is_some_and(|id| drop.contains(id)))
            .map(|(at, id)| json!([at, id]))
            .collect();
        if !taken.is_empty() {
            pins.insert(key.clone(), Value::Array(taken));
        }
    }
    pins
}

/// Archiving the `projects` row drops the project's pin, and the gesture does
/// that before it asks for the chats. Given the records, the note to store so a
/// restore knows of the pin; `None` when the project is not pinned.
pub fn note_of_project_pin(rows: &[(String, Value)], path: &str) -> Option<(String, Value)> {
    let pins = taken_pins(rows, &HashSet::from([format!("project:{path}")]));
    if pins.is_empty() {
        return None;
    }
    let key = note_key(path);
    let mut note = value_of(rows, &key)
        .cloned()
        .unwrap_or_else(|| json!({ "path": path, "root": path, "topicIds": [], "records": {}, "windows": {} }));
    note["pins"] = merged(&note["pins"], &pins);
    Some((key, note))
}

/// Every pin the gesture removes.
fn pins_to_drop(rows: &[(String, Value)], record_keys: &[String], path: &str, unpin: Option<&UnpinContents>) -> HashSet<String> {
    let mut pins = HashSet::from([format!("project:{path}")]);
    let Some(unpin) = unpin else { return pins };
    pins.extend(unpin.topic_ids.iter().chain(&unpin.pane_ids).cloned());
    for record in record_keys.iter().filter_map(|key| value_of(rows, key)) {
        pins.extend(list(&record["nonChatPanes"]).iter().filter_map(|pane| pane["id"].as_str().map(str::to_string)));
    }
    pins
}

/// The items of `first`, then those of `then` whose identity is new.
fn union(first: &[Value], then: &[Value], id: impl Fn(&Value) -> String) -> Value {
    let seen: HashSet<String> = first.iter().map(&id).collect();
    Value::Array(first.iter().chain(then.iter().filter(|item| !seen.contains(&id(item)))).cloned().collect())
}

fn merged(older: &Value, newer: &Map<String, Value>) -> Value {
    let mut out = older.as_object().cloned().unwrap_or_default();
    out.extend(newer.clone());
    Value::Object(out)
}

/// Writes down what the gesture is about to close. Must run BEFORE the chats'
/// purge.
pub fn note_project_archive(ports: &dyn TopicsPorts, path: &str, closing: &Closing) -> Result<(), String> {
    let rows = rows(ports)?;
    let keys = record_keys(ports, path);
    let mut records = Map::new();
    for key in &keys {
        let Some(record) = value_of(&rows, key).filter(|r| holds_tabs(r)) else { continue };
        let kept: Map<String, Value> = TAB_FIELDS.iter().filter_map(|f| record.get(*f).map(|v| (f.to_string(), v.clone()))).collect();
        records.insert(key.clone(), Value::Object(kept));
    }
    let mut windows = Map::new();
    for id in closing.window_ids {
        let key = format!("topic-browser:{id}");
        if let Some(window) = value_of(&rows, &key).filter(|v| js::truthy(v)) {
            windows.insert(key, window.clone());
        }
    }
    let pins = taken_pins(&rows, &pins_to_drop(&rows, &keys, path, closing.unpin));
    let closed_something = !closing.topic_ids.is_empty() || !records.is_empty();
    let note_at = note_key(path);
    let older = value_of(&rows, &note_at);
    let ids: Vec<Value> = closing.topic_ids.iter().map(|id| json!(id)).collect();
    let mut note = json!({
        "path": path,
        "root": closing.root.filter(|r| !r.is_empty()).unwrap_or(path),
        "topicIds": ids, "records": records, "windows": windows, "pins": pins,
    });
    let mut remember = closing.remember.cloned();
    if let Some(older) = older {
        note["topicIds"] = union(list(&older["topicIds"]), &ids, js::to_string);
        note["records"] = merged(&older["records"], &records);
        note["windows"] = merged(&older["windows"], &windows);
        note["pins"] = merged(&older["pins"], &pins);
        // A repeat that closes nothing keeps what only the first call was told.
        let kept = older.get("remember").cloned();
        remember = if closed_something { remember.or(kept) } else { kept.or(remember) };
    }
    if let Some(remember) = remember {
        note["remember"] = remember;
    }
    ports.ui_state_put(&note_at, &js::restringify(&note)).map(drop_seq)
}

fn drop_seq(_seq: i64) {}

/// Empties the tab record of the folder and drops its pin, so that no saved
/// pane brings the row back.
pub fn clear_project_from_ui_state(ports: &dyn TopicsPorts, path: &str, unpin: Option<&UnpinContents>) -> Result<(), String> {
    let keys = record_keys(ports, path);
    let pins = pins_to_drop(&rows(ports)?, &keys, path, unpin);
    ui_state::mutate_all(ports, &mut |key, parsed| {
        if keys.iter().any(|k| k == key) {
            if !holds_tabs(parsed) {
                return false;
            }
            parsed["nonChatPanes"] = json!([]);
            parsed["openChatTopicIds"] = json!([]);
            if let Some(record) = parsed.as_object_mut() {
                record.shift_remove("activeChatTopicId");
            }
            return true;
        }
        let Some(Value::Array(pinned)) = parsed.get_mut("pinnedItems") else { return false };
        let before = pinned.len();
        pinned.retain(|id| !id.as_str().is_some_and(|id| pins.contains(id)));
        pinned.len() != before
    })
}

/// The notes «Restore project» reads for this folder: its own and its working copies'.
pub fn project_archive_notes(ports: &dyn TopicsPorts, path: &str) -> Result<Vec<Value>, String> {
    let mut notes: Vec<(String, Value)> = rows(ports)?.into_iter().filter(|(key, _)| key.starts_with(PREFIX)).collect();
    notes.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(notes.into_iter().map(|(_, note)| note).filter(|n| n["path"].as_str() == Some(path) || n["root"].as_str() == Some(path)).collect())
}

fn write(ports: &dyn TopicsPorts, key: &str, value: &Value) -> Result<(), String> {
    let seq = ports.ui_state_put(key, &js::restringify(value))?;
    ports.broadcast(json!({ "type": "ui-state:updated", "key": key, "value": value, "payload_version": 2, "server_seq": seq }));
    Ok(())
}

fn entries(value: &Value) -> impl Iterator<Item = (&String, &Value)> {
    value.as_object().into_iter().flatten()
}

/// Puts back tabs, browser windows and pins, then forgets the notes.
pub fn restore_project_archive(ports: &dyn TopicsPorts, notes: &[Value]) -> Result<(), String> {
    for note in notes {
        let rows = rows(ports)?;
        for (key, record) in entries(&note["records"]) {
            let mut now = value_of(&rows, key).filter(|v| v.is_object()).cloned().unwrap_or_else(|| json!({}));
            let panes = union(list(&record["nonChatPanes"]), list(&now["nonChatPanes"]), |p| js::to_string(&p["id"]));
            let chats = union(list(&record["openChatTopicIds"]), list(&now["openChatTopicIds"]), js::to_string);
            now["nonChatPanes"] = panes;
            now["openChatTopicIds"] = chats;
            if js::truthy(&record["activeChatTopicId"]) {
                now["activeChatTopicId"] = record["activeChatTopicId"].clone();
            }
            write(ports, key, &now)?;
        }
        for (key, window) in entries(&note["windows"]) {
            if value_of(&rows, key).is_none() {
                write(ports, key, window)?;
            }
        }
        for (key, taken) in entries(&note["pins"]) {
            let Some(mut state) = value_of(&rows, key).cloned() else { continue };
            let Some(pinned) = state.get_mut("pinnedItems").and_then(Value::as_array_mut) else { continue };
            for pair in list(taken) {
                if !pinned.contains(&pair[1]) {
                    let at = usize::try_from(pair[0].as_u64().unwrap_or(0)).unwrap_or(0).min(pinned.len());
                    pinned.insert(at, pair[1].clone());
                }
            }
            write(ports, key, &state)?;
        }
        ports.ui_state_delete(&note_key(note["path"].as_str().unwrap_or_default()))?;
    }
    Ok(())
}
