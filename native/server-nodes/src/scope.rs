//! `scripts/lib/db/node-scope.ts`, the part the run routes use.

use rusqlite::{Connection, OptionalExtension};

use crate::{coded, match_one, Answer};

const RUN_KEY_PREFIX: &str = "node-run:";

/// A missing table (schema older than the migration) is "no".
pub(crate) fn is_node_device(db: &Connection, device: &str) -> bool {
    db.query_row("SELECT 1 FROM node_devices WHERE device_id = ?", [device], |_| Ok(()))
        .optional()
        .is_ok_and(|row| row.is_some())
}

pub(crate) fn may_drive_node_runs(db: &Connection, device: &str) -> rusqlite::Result<bool> {
    let channel: Option<String> = db
        .query_row("SELECT channel_device_id FROM primary_state WHERE id = 1", [], |r| r.get(0))
        .optional()?
        .flatten();
    if let Some(channel) = channel.filter(|c| !c.is_empty()) {
        return Ok(channel == device);
    }
    let mut stmt = db.prepare(
        "SELECT n.device_id, n.origin FROM node_devices n JOIN devices d ON d.id = n.device_id WHERE d.revoked_at IS NULL",
    )?;
    let live = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let Some((_, origin)) = live.iter().find(|(id, _)| id == device) else { return Ok(false) };
    Ok(origin.as_deref() != Some("paired") || live.len() == 1)
}

pub(crate) fn owns_node_run(db: &Connection, task: &str, device: &str) -> rusqlite::Result<bool> {
    let key: Option<String> = db
        .query_row("SELECT claude_task_id FROM tasks WHERE id = ?", [task], |r| r.get(0))
        .optional()?
        .flatten();
    if !key.is_some_and(|k| k.starts_with(RUN_KEY_PREFIX)) {
        return Ok(false);
    }
    let caller = db
        .query_row("SELECT device_id, machine_id FROM node_run_callers WHERE task_id = ?", [task], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
        })
        .optional()?;
    let Some((caller_device, caller_machine)) = caller else { return Ok(true) };
    if caller_device == device {
        return Ok(true);
    }
    let mine: Option<String> = db
        .query_row("SELECT machine_id FROM node_devices WHERE device_id = ?", [device], |r| r.get(0))
        .optional()?
        .flatten();
    Ok(caller_machine.is_some() && mine == caller_machine)
}

/// `recordNodeRunCaller`.
pub(crate) fn record_node_run_caller(db: &Connection, task: &str, device: &str, now: i64) -> rusqlite::Result<()> {
    let machine: Option<String> = db
        .query_row("SELECT machine_id FROM node_devices WHERE device_id = ?", [device], |r| r.get(0))
        .optional()?
        .flatten();
    db.execute(
        "INSERT OR REPLACE INTO node_run_callers (task_id, device_id, machine_id, created_at) VALUES (?, ?, ?, ?)",
        rusqlite::params![task, device, machine, now],
    )?;
    Ok(())
}

pub(crate) fn refuse_foreign_node_run(db: &Connection, pathname: &str, device: Option<&str>) -> rusqlite::Result<Option<Answer>> {
    let Some(device) = device.filter(|d| !d.is_empty()) else { return Ok(None) };
    if !pathname.starts_with("/api/nodes/runs") || !is_node_device(db, device) {
        return Ok(None);
    }
    if !may_drive_node_runs(db, device)? {
        return Ok(Some(coded(403, "only the primary holding this node's channel drives its runs", "node_run_scope")));
    }
    let parts = ["/bundle", "/media", "/answers", ""];
    let run = parts.iter().find_map(|part| match_one(pathname, &format!("/api/nodes/runs/:id{part}")));
    let Some(run) = run.filter(|r| !r.is_empty()) else { return Ok(None) };
    let known = db.query_row("SELECT 1 FROM tasks WHERE id = ?", [&run], |_| Ok(())).optional()?.is_some();
    if !known || owns_node_run(db, &run, device)? {
        return Ok(None);
    }
    Ok(Some(coded(403, "not a run this credential created", "node_run_scope")))
}
