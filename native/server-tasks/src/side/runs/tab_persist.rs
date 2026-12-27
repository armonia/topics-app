//! The browser tabs an agent opens for a card, written by the server so they
//! survive with no window open (`server/services/task-tab-persist.ts`).
//! Writes `ui_state`.

use serde_json::{json, Map, Value};
use topics_server_core::js;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};

use super::text;
use crate::ports::RunPorts;

pub fn task_tabs_key(task_id: &str) -> String {
    format!("task-browser-tabs:{task_id}")
}

fn title_rank(source: Option<&str>) -> u8 {
    match source {
        Some("user") => 2,
        Some("agent") => 1,
        _ => 0,
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Tab {
    pub context_id: String,
    pub url: String,
    pub title: String,
    pub seq: f64,
    pub parked: bool,
    pub title_source: Option<String>,
    pub login_handle: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Tabs {
    pub tabs: Vec<Tab>,
    pub active_context_id: Option<String>,
    pub next_seq: f64,
}

impl Tab {
    fn to_value(&self) -> Value {
        let mut map = Map::new();
        map.insert("contextId".into(), self.context_id.clone().into());
        map.insert("url".into(), self.url.clone().into());
        map.insert("title".into(), self.title.clone().into());
        map.insert("seq".into(), json!(self.seq));
        if self.parked {
            map.insert("parked".into(), true.into());
        }
        if let Some(source) = &self.title_source {
            map.insert("titleSource".into(), source.clone().into());
        }
        if let Some(handle) = &self.login_handle {
            map.insert("loginHandle".into(), handle.clone().into());
        }
        Value::Object(map)
    }
}

impl Tabs {
    pub fn to_value(&self) -> Value {
        json!({
            "tabs": self.tabs.iter().map(Tab::to_value).collect::<Vec<_>>(),
            "activeContextId": self.active_context_id,
            "nextSeq": self.next_seq,
        })
    }
}

/// Anything not recognisable comes back empty.
pub fn parse_task_tabs(raw: &Value) -> Tabs {
    if !raw.is_object() && !raw.is_array() {
        return Tabs::default();
    }
    let mut tabs: Vec<Tab> = Vec::new();
    let mut max_seq = -1.0_f64;
    for t in raw["tabs"].as_array().map(Vec::as_slice).unwrap_or_default() {
        let Some(context_id) = t["contextId"].as_str().filter(|c| !c.is_empty()) else { continue };
        let seq = t["seq"].as_f64().filter(|n| n.is_finite()).unwrap_or(tabs.len() as f64);
        max_seq = max_seq.max(seq);
        tabs.push(Tab {
            context_id: context_id.into(),
            url: t["url"].as_str().unwrap_or("").into(),
            title: t["title"].as_str().unwrap_or("").into(),
            seq,
            parked: t["parked"].as_bool() == Some(true),
            title_source: t["titleSource"].as_str().filter(|s| matches!(*s, "user" | "agent" | "auto")).map(str::to_string),
            login_handle: t["loginHandle"].as_str().filter(|s| !s.is_empty()).map(str::to_string),
        });
    }
    let active = raw["activeContextId"].as_str().filter(|a| tabs.iter().any(|t| t.context_id == *a)).map(str::to_string);
    let next_seq = raw["nextSeq"].as_f64().filter(|n| *n > max_seq).unwrap_or(max_seq + 1.0);
    Tabs { tabs, active_context_id: active, next_seq }
}

/// Adds or refreshes the tab of a context, idempotent. A title replaces one of
/// lower or equal authority only.
pub fn upsert_task_tab(state: &Tabs, context_id: &str, url: &str, title: &str, source: &str) -> Tabs {
    let mut next = state.clone();
    next.active_context_id = Some(context_id.into());
    let mut found = false;
    for tab in next.tabs.iter_mut().filter(|t| t.context_id == context_id) {
        found = true;
        let accepts = !title.is_empty() && title_rank(Some(source)) >= title_rank(tab.title_source.as_deref());
        if !url.is_empty() {
            tab.url = url.into();
        }
        if accepts {
            tab.title = title.into();
            tab.title_source = Some(source.into());
        }
        tab.parked = false;
    }
    if !found {
        next.tabs.push(Tab {
            context_id: context_id.into(),
            url: url.into(),
            title: title.into(),
            seq: state.next_seq,
            parked: false,
            title_source: (!title.is_empty() && source != "auto").then(|| source.to_string()),
            login_handle: None,
        });
        next.next_seq = state.next_seq + 1.0;
    }
    next
}

/// `db.transaction(...).immediate()`: nested, a savepoint.
pub(crate) fn immediate<T>(db: &Connection, run: impl FnOnce() -> rusqlite::Result<T>) -> rusqlite::Result<T> {
    let nested = !db.is_autocommit();
    db.execute_batch(if nested { "SAVEPOINT runs" } else { "BEGIN IMMEDIATE" })?;
    let answer = run().and_then(|value| {
        db.execute_batch(if nested { "RELEASE runs" } else { "COMMIT" })?;
        Ok(value)
    });
    if answer.is_err() {
        let _ = db.execute_batch(if nested { "ROLLBACK TO runs; RELEASE runs" } else { "ROLLBACK" });
    }
    answer
}

/// Records the tab the agent just opened. Best effort: `false` when nothing was
/// written.
pub fn persist_agent_task_tab(db: &Connection, ports: &dyn RunPorts, task_id: &str, context_id: &str, url: &str, title: &str) -> bool {
    if task_id.is_empty() || context_id.is_empty() {
        return false;
    }
    let source = if title.is_empty() { "auto" } else { "agent" };
    write_tabs(db, ports, task_id, |current| parse_task_tabs(&upsert_task_tab(&current, context_id, url, title, source).to_value()))
}

/// Binds a saved login handle to the card tab being driven. Returns the card.
pub fn attach_login_handle(db: &Connection, ports: &dyn RunPorts, context_id: &str, handle: &str) -> Option<String> {
    if context_id.is_empty() || handle.is_empty() {
        return None;
    }
    let (task_id, _) = find_task_tab_owner(db, ports, context_id)?;
    let written = write_tabs(db, ports, &task_id, |mut current| {
        current.tabs.iter_mut().filter(|t| t.context_id == context_id).for_each(|t| t.login_handle = Some(handle.into()));
        current
    });
    written.then_some(task_id)
}

fn tab_rows(db: &Connection, like: &str) -> rusqlite::Result<Vec<(String, String)>> {
    let mut statement = db.prepare("SELECT key, value FROM ui_state WHERE key LIKE 'task-browser-tabs:%' AND value LIKE ?")?;
    let rows = statement.query_map([like], |r| Ok((r.get(0)?, r.get(1)?)))?;
    rows.collect()
}

/// The card that owns this tab (also by its workspace twin), and the tab.
pub fn find_task_tab_owner(db: &Connection, ports: &dyn RunPorts, context_id: &str) -> Option<(String, Value)> {
    if context_id.is_empty() {
        return None;
    }
    let wanted = ports.task_tab_context_id_of(context_id);
    for (key, value) in tab_rows(db, &format!("%{wanted}%")).ok()? {
        let Ok(parsed) = serde_json::from_str::<Value>(&value) else { continue };
        if let Some(tab) = parse_task_tabs(&parsed).tabs.iter().find(|t| t.context_id == wanted) {
            let task_id = key.get("task-browser-tabs:".len()..).unwrap_or("").to_string();
            return Some((task_id, tab.to_value()));
        }
    }
    None
}

/// The one write of the record: read, change, write and broadcast if the bytes
/// differ.
fn write_tabs(db: &Connection, ports: &dyn RunPorts, task_id: &str, change: impl FnOnce(Tabs) -> Tabs) -> bool {
    let key = task_tabs_key(task_id);
    let outcome = immediate(db, || {
        let row: Option<Option<String>> = db.query_row("SELECT value FROM ui_state WHERE key = ?", [&key], |r| r.get(0)).optional()?;
        let row = row.flatten();
        let current = row.as_deref().filter(|v| !text::trim(v).is_empty()).and_then(|v| serde_json::from_str(v).ok()).unwrap_or(Value::Null);
        let serialized = js::stringify(&change(parse_task_tabs(&current)).to_value());
        if row.as_deref() == Some(serialized.as_str()) {
            return Ok(None);
        }
        let max: i64 = db.query_row("SELECT COALESCE(MAX(server_seq), 0) AS maxSeq FROM ui_state", [], |r| r.get(0))?;
        let seq = max + 1;
        db.execute(
            "INSERT INTO ui_state (key, value, payload_version, server_seq, updated_at)
         VALUES (?, ?, 2, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           payload_version = 2,
           server_seq = excluded.server_seq,
           updated_at = datetime('now')",
            rusqlite::params![key, serialized, seq],
        )?;
        Ok(Some((serialized, seq)))
    });
    match outcome {
        Ok(Some((value, seq))) => {
            ports.broadcast(json!({
                "type": "ui-state:updated",
                "key": key,
                "value": serde_json::from_str::<Value>(&value).unwrap_or(Value::Null),
                "payload_version": 2,
                "server_seq": seq,
            }));
            true
        }
        Ok(None) => false,
        Err(error) => {
            ports.log(&format!("[task-tabs] persist failed for taskId={task_id}: {error}"));
            false
        }
    }
}
