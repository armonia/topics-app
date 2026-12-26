//! Moving panes and chats into a project window, server side
//! (`server/lib/relocate-pane.ts`).
//!
//! Writes `ui_state` in one immediate transaction. That table has other writers
//! in Bun, so this runs only in the process that owns it.

use serde_json::{json, Map, Value};
use topics_server_core::js::stringify;
use topics_server_core::rusqlite::{params, types::Value as SqlValue, Connection, OptionalExtension};

use crate::ports::ProjectKeys;
use crate::tool_output_store::text::{parse_js, transaction, truthy};
use crate::tool_output_store::StoreError;

const APP_KEY: &str = "pane-store-v2";

/// A non-chat pane to move; `fallback` is used when it is not in the standalone store.
#[derive(Debug, Clone, Default)]
pub struct PaneToMove {
    pub id: String,
    pub fallback: Option<Value>,
}

#[derive(Debug, Clone, Default)]
pub struct RelocationRequest {
    pub panes: Vec<PaneToMove>,
    /// Chats to open inside the project: their standalone pane goes away.
    pub chat_topic_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Relocation {
    pub membership_key: String,
    pub moved_pane_ids: Vec<String>,
    pub moved_topic_ids: Vec<String>,
}

/// The stored value, `None` when missing, unreadable or falsy.
fn read_ui(db: &Connection, key: &str) -> Result<Option<Value>, StoreError> {
    let row = db
        .query_row("SELECT value FROM ui_state WHERE key = ?", params![key], |r| r.get::<_, SqlValue>(0))
        .optional()?;
    let Some(SqlValue::Text(text)) = row else { return Ok(None) };
    Ok(parse_js(&text).ok().filter(|v| truthy(Some(v))))
}

/// A truthy primitive cannot take a property: JavaScript throws there.
fn cannot_write(value: &Value) -> Result<(), StoreError> {
    match value {
        Value::Object(_) | Value::Array(_) => Ok(()),
        other => Err(StoreError::Invalid(format!("TypeError: cannot create a property on {}", stringify(other)))),
    }
}

/// Removes the panes from the standalone store and leaves a tombstone for each.
fn splice_out(app: &mut Value, ids: &[String], captured: &mut Map<String, Value>, now_ms: i64) -> Result<(), StoreError> {
    cannot_write(app)?;
    let Some(app) = app.as_object_mut() else { return Ok(()) };
    if let Some(panes) = app.get_mut("panes").and_then(Value::as_object_mut) {
        for id in ids {
            if !truthy(panes.get(id)) {
                continue;
            }
            let mut rest = match panes.shift_remove(id) {
                Some(Value::Object(pane)) => pane,
                _ => Map::new(),
            };
            rest.shift_remove("scrollOffset");
            captured.insert(id.clone(), Value::Object(rest));
        }
    }
    let strip = |group: &mut Value| {
        if let Some(pane_ids) = group.get_mut("paneIds").and_then(Value::as_array_mut) {
            pane_ids.retain(|x| !x.as_str().is_some_and(|x| ids.iter().any(|id| id == x)));
        }
    };
    match app.get_mut("groups") {
        Some(Value::Object(groups)) => groups.values_mut().for_each(strip),
        Some(Value::Array(groups)) => groups.iter_mut().for_each(strip),
        _ => {}
    }
    let mut tombstones = match app.get("tombstones") {
        Some(Value::Object(known)) => known.clone(),
        // An array takes the named properties and JSON drops them.
        Some(Value::Array(_)) => return Ok(()),
        _ => Map::new(),
    };
    // Only what was really there gets a tombstone.
    for id in ids.iter().filter(|id| captured.contains_key(*id)) {
        tombstones.insert(id.clone(), json!(now_ms));
    }
    app.insert("tombstones".into(), Value::Object(tombstones));
    Ok(())
}

fn array_field<'a>(object: &'a mut Map<String, Value>, key: &str) -> &'a mut Vec<Value> {
    if !object.get(key).is_some_and(Value::is_array) {
        object.insert(key.into(), Value::Array(Vec::new()));
    }
    match object.get_mut(key) {
        Some(Value::Array(items)) => items,
        _ => unreachable!("the key was just set to an array"),
    }
}

/// Moves panes and chats into the project window, de-duplicated, and hands every
/// `ui-state:updated` frame to `broadcast` after the commit.
pub fn relocate_into_project(
    db: &Connection,
    keys: &dyn ProjectKeys,
    broadcast: &mut dyn FnMut(Value),
    request: &RelocationRequest,
    project_dir: &str,
    now_ms: i64,
) -> Result<Relocation, StoreError> {
    let membership_key = keys.project_panes_key(project_dir);
    // A standalone chat pane has the bare topic id on old installs, `chat:<id>` on new ones.
    let mut splice_ids: Vec<String> = Vec::new();
    let chat_panes = request.chat_topic_ids.iter().flat_map(|id| [id.clone(), format!("chat:{id}")]);
    for id in request.panes.iter().map(|p| p.id.clone()).chain(chat_panes) {
        if !splice_ids.contains(&id) {
            splice_ids.push(id);
        }
    }

    let (writes, moved_pane_ids) = transaction(db, true, || {
        let mut writes: Vec<(String, Value)> = Vec::new();
        let mut captured = Map::new();
        if let Some(mut app) = read_ui(db, APP_KEY)? {
            splice_out(&mut app, &splice_ids, &mut captured, now_ms)?;
            writes.push((APP_KEY.to_string(), app));
        }

        let mut membership = read_ui(db, &membership_key)?.unwrap_or_else(|| json!({ "nonChatPanes": [], "openChatTopicIds": [] }));
        cannot_write(&membership)?;
        let mut moved = Vec::new();
        // An array takes the named properties, which JSON then drops.
        let mut unsaved = Map::new();
        {
            let membership = membership.as_object_mut().unwrap_or(&mut unsaved);
            let panes = array_field(membership, "nonChatPanes");
            for p in &request.panes {
                let Some(shape) = captured.get(&p.id).or_else(|| p.fallback.as_ref().filter(|f| truthy(Some(f)))) else { continue };
                moved.push(p.id.clone());
                if !panes.iter().any(|x| x.get("id").and_then(Value::as_str) == Some(p.id.as_str())) {
                    panes.push(shape.clone());
                }
            }
            let topics = array_field(membership, "openChatTopicIds");
            for topic_id in &request.chat_topic_ids {
                if !topics.iter().any(|t| t.as_str() == Some(topic_id)) {
                    topics.push(json!(topic_id));
                }
            }
        }
        writes.push((membership_key.clone(), membership));

        let mut out = Vec::new();
        for (key, value) in writes {
            let max: i64 = db.query_row("SELECT COALESCE(MAX(server_seq), 0) FROM ui_state", [], |r| r.get(0))?;
            let seq = max + 1;
            db.execute(
                "INSERT INTO ui_state (key, value, payload_version, server_seq, updated_at)
         VALUES (?, ?, 2, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value, payload_version = 2,
           server_seq = excluded.server_seq, updated_at = datetime('now')",
                params![key, stringify(&value), seq],
            )?;
            out.push((key, value, seq));
        }
        Ok::<_, StoreError>((out, moved))
    })?;

    for (key, value, seq) in writes {
        broadcast(json!({ "type": "ui-state:updated", "key": key, "value": value, "payload_version": 2, "server_seq": seq }));
    }
    Ok(Relocation { membership_key, moved_pane_ids, moved_topic_ids: request.chat_topic_ids.clone() })
}

/// A terminal tab has no chat topic: it is declared to the project with the
/// minimal shape of a Claude Code tab. Returns `(pane_id, membership_key)`.
#[allow(clippy::too_many_arguments)]
pub fn move_terminal_pane_to_project(
    db: &Connection,
    keys: &dyn ProjectKeys,
    broadcast: &mut dyn FnMut(Value),
    terminal_id: &str,
    name: Option<&str>,
    project_dir: &str,
    now_ms: i64,
) -> Result<(String, String), StoreError> {
    let pane_id = format!("terminal:{terminal_id}");
    let title = name.filter(|n| !n.is_empty()).unwrap_or("Claude Code");
    let fallback = json!({ "id": pane_id, "type": "terminal", "title": title, "preview": false, "terminalType": "claude-code" });
    let request = RelocationRequest { panes: vec![PaneToMove { id: pane_id.clone(), fallback: Some(fallback) }], chat_topic_ids: Vec::new() };
    let moved = relocate_into_project(db, keys, broadcast, &request, project_dir, now_ms)?;
    Ok((pane_id, moved.membership_key))
}

/// A chat entering a project takes its browser panes with it.
pub fn move_topic_to_project(
    db: &Connection,
    keys: &dyn ProjectKeys,
    broadcast: &mut dyn FnMut(Value),
    topic_id: &str,
    browser_context_ids: &[String],
    project_dir: &str,
    now_ms: i64,
) -> Result<Relocation, StoreError> {
    let request = RelocationRequest {
        panes: browser_context_ids.iter().map(|ctx| PaneToMove { id: format!("browser:{ctx}"), fallback: None }).collect(),
        chat_topic_ids: vec![topic_id.to_string()],
    };
    relocate_into_project(db, keys, broadcast, &request, project_dir, now_ms)
}
