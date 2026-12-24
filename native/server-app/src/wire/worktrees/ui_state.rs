//! `purgeWorktreeFromUiState`: no open window may bring a deleted worktree back.

use serde_json::{json, Value};
use topics_server_core::js;
use topics_server_core::rusqlite::{self, Connection};

/// Takes the id out of one record. `false`: it was not there.
fn strip(value: &mut Value, id: &str) -> bool {
    let Some(record) = value.as_object_mut() else { return false };
    let mut changed = false;
    if let Some(open) = record.get_mut("openWorktreeIds").and_then(Value::as_array_mut) {
        let before = open.len();
        open.retain(|v| v != id);
        changed |= open.len() != before;
    }
    if record.get("activeWorktreeId").is_some_and(|v| v == id) {
        record.shift_remove("activeWorktreeId");
        changed = true;
    }
    if let Some(panes) = record.get_mut("worktreeIdsByPane").and_then(Value::as_object_mut) {
        let before = panes.len();
        panes.retain(|_, v| v != id);
        changed |= panes.len() != before;
    }
    changed
}

/// All the rows or none. Returns the frames of what changed.
pub fn purge(db: &Connection, id: &str) -> rusqlite::Result<Vec<Value>> {
    let tx = rusqlite::Transaction::new_unchecked(db, rusqlite::TransactionBehavior::Immediate)?;
    let rows = tx.prepare("SELECT key, value FROM ui_state")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<(String, String)>>>()?;
    let mut seq: i64 = tx.query_row("SELECT COALESCE(MAX(server_seq), 0) FROM ui_state", [], |r| r.get(0))?;
    let mut frames = Vec::new();
    for (key, raw) in rows {
        let Ok(mut value) = serde_json::from_str::<Value>(&raw) else { continue };
        if !strip(&mut value, id) {
            continue;
        }
        seq += 1;
        tx.execute(
            "UPDATE ui_state SET value = ?, payload_version = 2, server_seq = ?, updated_at = datetime('now') WHERE key = ?",
            rusqlite::params![js::stringify(&value), seq, key],
        )?;
        frames.push(json!({ "type": "ui-state:updated", "key": key, "value": value, "payload_version": 2, "server_seq": seq }));
    }
    tx.commit()?;
    Ok(frames)
}
