//! Boot-time cleanup of orphan references in `ui_state`
//! (`services/ui-state-orphan-cleanup.ts`). The table has several writers, so
//! this only plans; [`UiStateWriter`] applies.

use std::collections::HashSet;

use serde::Serialize;
use serde_json::{Map, Value};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};

use crate::nodes::jsval::stringify;
use crate::ports::nodes::UiStateWriter;

const SCALAR_REF_FIELDS: [&str; 5] = ["activeChatTopicId", "activePaneId", "focusedPaneId", "focusedTopicId", "activeTopicId"];
/// A project's own rows own their project-bound topics: members, not orphans.
const PROJECT_SCOPED_KEY_PREFIXES: [&str; 2] = ["topics-project-panes-", "topics-project-layout-"];
const BROWSER_PREFIX: &str = "browser:";

fn is_uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() })
}

fn has_orphan_id(value: &Value, orphans: &HashSet<String>) -> bool {
    value.get("id").and_then(Value::as_str).is_some_and(|id| orphans.contains(id))
}

/// Strips every orphan id and says how many went.
fn strip_orphans(input: Value, orphans: &HashSet<String>, removed: &mut usize) -> Value {
    match input {
        Value::Array(items) => {
            let mut next = Vec::new();
            for item in items {
                if item.as_str().is_some_and(|s| orphans.contains(s)) || has_orphan_id(&item, orphans) {
                    *removed += 1;
                    continue;
                }
                next.push(strip_orphans(item, orphans, removed));
            }
            Value::Array(next)
        }
        Value::Object(map) => {
            let mut next = Map::new();
            for (key, value) in map {
                if (is_uuid(&key) && orphans.contains(&key)) || has_orphan_id(&value, orphans) {
                    *removed += 1;
                    continue;
                }
                if SCALAR_REF_FIELDS.contains(&key.as_str()) && value.as_str().is_some_and(|s| orphans.contains(s)) {
                    next.insert(key, Value::Null);
                    *removed += 1;
                    continue;
                }
                let value = strip_orphans(value, orphans, removed);
                // Assigning `__proto__` in JavaScript sets no key.
                if key != "__proto__" {
                    next.insert(key, value);
                }
            }
            Value::Object(next)
        }
        other => other,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RewrittenRow {
    pub key: String,
    pub value: String,
    pub removed: usize,
}

#[derive(Debug, Default, PartialEq, Serialize)]
pub struct KeyReport {
    pub key: String,
    pub removed: usize,
}

#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupReport {
    pub rows_affected: usize,
    pub refs_removed: usize,
    pub per_key: Vec<KeyReport>,
}

fn report(plans: &[RewrittenRow]) -> CleanupReport {
    CleanupReport {
        rows_affected: plans.len(),
        refs_removed: plans.iter().map(|p| p.removed).sum(),
        per_key: plans.iter().map(|p| KeyReport { key: p.key.clone(), removed: p.removed }).collect(),
    }
}

fn state_rows(db: &Connection, sql: &str) -> rusqlite::Result<Vec<(String, Option<String>)>> {
    db.prepare(sql)?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect()
}

fn parsed(value: Option<&str>) -> Option<Value> {
    serde_json::from_str::<Value>(value?).ok().filter(|v| v.is_object() || v.is_array())
}

/// Topics bound to a project never belong in a standalone structure.
pub fn purge_orphan_topic_refs(db: &Connection, writer: &impl UiStateWriter) -> rusqlite::Result<CleanupReport> {
    let orphans: HashSet<String> = db
        .prepare("SELECT id FROM topics WHERE project_path IS NOT NULL AND project_path != '' AND archived = 0")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    if orphans.is_empty() {
        return Ok(CleanupReport::default());
    }
    let mut plans = Vec::new();
    for (key, value) in state_rows(db, "SELECT key, value FROM ui_state")? {
        if PROJECT_SCOPED_KEY_PREFIXES.iter().any(|p| key.starts_with(p)) {
            continue;
        }
        let Some(value) = parsed(value.as_deref()) else { continue };
        let mut removed = 0;
        let cleaned = strip_orphans(value, &orphans, &mut removed);
        if removed > 0 {
            plans.push(RewrittenRow { key, value: stringify(&cleaned), removed });
        }
    }
    if !plans.is_empty() {
        writer.upsert(&plans)?;
    }
    Ok(report(&plans))
}

fn archived_browser_pane(id: &str, is_archived: &dyn Fn(&str) -> bool) -> bool {
    id.strip_prefix(BROWSER_PREFIX).is_some_and(|topic| is_uuid(topic) && is_archived(topic))
}

/// Drops, in place, every `browser:<topic>` pane whose chat is archived, from
/// both shapes a client writes.
pub fn drop_archived_browser_panes(value: &mut Value, is_archived: &dyn Fn(&str) -> bool) -> usize {
    let mut removed = 0;
    if let Some(panes) = value.get_mut("nonChatPanes").and_then(Value::as_array_mut) {
        let before = panes.len();
        panes.retain(|p| !p.get("id").and_then(Value::as_str).is_some_and(|id| archived_browser_pane(id, is_archived)));
        removed += before - panes.len();
    }
    let mut gone = HashSet::new();
    if let Some(panes) = value.get_mut("panes").and_then(Value::as_object_mut) {
        gone = panes.keys().filter(|id| archived_browser_pane(id, is_archived)).cloned().collect();
        panes.retain(|id, _| !gone.contains(id));
        removed += gone.len();
    }
    if !gone.is_empty() {
        let groups: Vec<&mut Value> = match value.get_mut("groups") {
            Some(Value::Object(map)) => map.values_mut().collect(),
            Some(Value::Array(items)) => items.iter_mut().collect(),
            _ => Vec::new(),
        };
        for group in groups {
            if let Some(ids) = group.get_mut("paneIds").and_then(Value::as_array_mut) {
                ids.retain(|id| !id.as_str().is_some_and(|id| gone.contains(id)));
            }
        }
    }
    removed
}

fn is_archived(db: &Connection, id: &str) -> bool {
    db.query_row("SELECT 1 AS x FROM topics WHERE id = ? AND archived = 1", [id], |_| Ok(())).optional().ok().flatten().is_some()
}

/// The boot backstop for rows written before archiving purged the pane.
pub fn purge_archived_browser_panes(db: &Connection, writer: &impl UiStateWriter) -> rusqlite::Result<CleanupReport> {
    let mut plans = Vec::new();
    for (key, value) in state_rows(db, "SELECT key, value FROM ui_state WHERE key LIKE 'topics-project-panes-%'")? {
        let Some(mut value) = parsed(value.as_deref()) else { continue };
        let removed = drop_archived_browser_panes(&mut value, &|id| is_archived(db, id));
        if removed > 0 {
            plans.push(RewrittenRow { key, value: stringify(&value), removed });
        }
    }
    if !plans.is_empty() {
        writer.update(&plans)?;
    }
    Ok(report(&plans))
}

/// The write-path filter: a window holding the tab would push it back.
pub fn drop_archived_browser_panes_in_db(db: &Connection, mut payload: Value) -> Value {
    if payload.is_object() {
        drop_archived_browser_panes(&mut payload, &|id| is_archived(db, id));
    }
    payload
}
