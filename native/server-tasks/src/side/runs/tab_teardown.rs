//! The browser state of archived cards is removed
//! (`server/services/task-tab-teardown.ts`). Writes `ui_state`.

use std::collections::HashSet;

use serde::Serialize;
use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, params_from_iter, Connection, OptionalExtension};

use super::tab_persist::{immediate, parse_task_tabs};
use super::text;
use crate::api::Result;
use crate::ports::RunPorts;

pub use topics_server_shared::server::tab_resolver::TASK_TABS_PREFIX;
pub use topics_server_shared::server::tab_resolver::TASK_LAYOUT_PREFIX;

pub fn task_browser_keys(task_id: &str) -> [String; 2] {
    [format!("{TASK_TABS_PREFIX}{task_id}"), format!("{TASK_LAYOUT_PREFIX}{task_id}")]
}

/// What the purge may tell the live server; the boot sweep tells nobody.
#[derive(Clone, Copy)]
pub enum Live {
    Yes,
    No,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeardownReport {
    pub task_ids: Vec<String>,
    pub keys_deleted: Vec<String>,
    pub bytes_freed: usize,
    pub contexts_released: Vec<String>,
}

fn strings(db: &Connection, sql: &str, values: &[&str]) -> rusqlite::Result<Vec<String>> {
    let mut statement = db.prepare(sql)?;
    let rows = statement.query_map(params_from_iter(values), |r| r.get(0))?;
    rows.collect()
}

/// The card and all its descendants, at any depth.
pub fn task_subtree_ids(db: &Connection, task_id: &str) -> Result<Vec<String>> {
    if task_id.is_empty() {
        return Ok(Vec::new());
    }
    let ids = strings(
        db,
        "WITH RECURSIVE subtree(id) AS (
         SELECT id FROM tasks WHERE id = ?
         UNION ALL
         SELECT t.id FROM tasks t JOIN subtree s ON t.parent_task_id = s.id
       )
       SELECT id FROM subtree",
        &[task_id],
    )?;
    Ok(if ids.is_empty() { vec![task_id.into()] } else { ids })
}

fn remove(db: &Connection, keys: &[String]) -> rusqlite::Result<Vec<(String, String)>> {
    let marks = vec!["?"; keys.len()].join(",");
    immediate(db, || {
        let mut statement = db.prepare(&format!("SELECT key, value FROM ui_state WHERE key IN ({marks})"))?;
        let rows = statement.query_map(params_from_iter(keys), |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<(String, String)>>>()?;
        if !rows.is_empty() {
            db.execute(&format!("DELETE FROM ui_state WHERE key IN ({marks})"), params_from_iter(keys))?;
        }
        Ok(rows)
    })
}

/// Deletes the two `ui_state` keys of each card and releases the browser
/// contexts found in them.
pub fn purge_task_browser_state(db: &Connection, ports: &dyn RunPorts, live: Live, task_ids: &[String]) -> TeardownReport {
    let mut seen = HashSet::new();
    let ids: Vec<String> = task_ids.iter().filter(|id| !id.is_empty() && seen.insert(id.as_str())).cloned().collect();
    if ids.is_empty() {
        return TeardownReport::default();
    }
    let keys: Vec<String> = ids.iter().flat_map(|id| task_browser_keys(id)).collect();
    let found = match remove(db, &keys) {
        Ok(found) => found,
        Err(error) => {
            ports.log(&format!("[task-tabs] teardown fallito per taskIds={}: {error}", ids.join(",")));
            return TeardownReport { task_ids: ids, ..Default::default() };
        }
    };
    if found.is_empty() {
        return TeardownReport { task_ids: ids, ..Default::default() };
    }
    let mut contexts = Vec::new();
    for (key, value) in &found {
        if !key.starts_with(TASK_TABS_PREFIX) {
            continue;
        }
        let Ok(parsed) = serde_json::from_str::<Value>(value) else { continue };
        for tab in parse_task_tabs(&parsed).tabs {
            let twin = ports.workspace_twin_context_id(&tab.context_id);
            contexts.push(tab.context_id);
            contexts.push(twin);
        }
    }
    if matches!(live, Live::Yes) {
        for context_id in &contexts {
            ports.broadcast(json!({ "type": "browser:close-pane", "contextId": context_id }));
            ports.destroy_browser_context(context_id);
        }
    }
    TeardownReport {
        task_ids: ids,
        bytes_freed: found.iter().map(|(k, v)| text::len(k) + text::len(v)).sum(),
        keys_deleted: found.into_iter().map(|(k, _)| k).collect(),
        contexts_released: contexts,
    }
}

/// The hook of archiving: the card and its whole subtree.
pub fn teardown_archived_task_browser_state(db: &Connection, ports: &dyn RunPorts, task_id: &str) -> Result<TeardownReport> {
    Ok(purge_task_browser_state(db, ports, Live::Yes, &task_subtree_ids(db, task_id)?))
}

/// The boot pass: every key whose card is archived or gone.
pub fn sweep_archived_task_browser_state(db: &Connection, ports: &dyn RunPorts, live: Live) -> Result<TeardownReport> {
    let keys = strings(
        db,
        "SELECT key FROM ui_state WHERE key LIKE 'task-browser-tabs:%' OR key LIKE 'task-browser-layout:%'",
        &[],
    )?;
    if keys.is_empty() {
        return Ok(TeardownReport::default());
    }
    let total: i64 = db.query_row("SELECT COUNT(*) AS total FROM tasks", [], |r| r.get(0))?;
    let mut seen = HashSet::new();
    let mut doomed = Vec::new();
    for key in &keys {
        let id = key.strip_prefix(TASK_TABS_PREFIX).or_else(|| key.get(TASK_LAYOUT_PREFIX.len()..)).unwrap_or("");
        if id.is_empty() || !seen.insert(id) {
            continue;
        }
        let archived: Option<Option<i64>> = db.query_row("SELECT archived FROM tasks WHERE id = ?", [id], |r| r.get(0)).optional()?;
        match archived {
            Some(flag) if flag.unwrap_or(0) != 0 => doomed.push(id.to_string()),
            None if total > 0 => doomed.push(id.to_string()),
            _ => {}
        }
    }
    Ok(purge_task_browser_state(db, ports, live, &doomed))
}
