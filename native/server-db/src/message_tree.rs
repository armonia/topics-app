//! `server/db/message-tree.ts`: cutting a conversation without throwing away the
//! branches. What is deleted is the whole subtree after the cut, on every branch.

use std::collections::{HashMap, HashSet};

use rusqlite::types::Value;
use rusqlite::{params, Connection};

use crate::js;
use crate::migrate::transaction;
use crate::Result;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Truncated {
    /// Messages removed, subtree included.
    pub deleted_messages: usize,
    pub deleted_branches: usize,
    pub deleted_markers: usize,
    /// Messages left in the session, alternative branches included.
    pub remaining_messages: usize,
}

struct Row {
    id: Value,
    parent: Value,
}

/// Every descendant of `from`, shallowest first.
fn subtree<'a>(rows: &'a [Row], from: Vec<&'a Value>) -> Vec<&'a Value> {
    let mut children: HashMap<String, Vec<&Value>> = HashMap::new();
    for row in rows.iter().filter(|r| r.parent != Value::Null) {
        children
            .entry(js::to_string(&row.parent))
            .or_default()
            .push(&row.id);
    }
    let mut seen = HashSet::new();
    let mut out: Vec<&Value> = from
        .into_iter()
        .filter(|id| seen.insert(js::to_string(id)))
        .collect();
    let mut next = 0;
    while next < out.len() {
        // A cycle is visited once.
        for &child in children
            .get(&js::to_string(out[next]))
            .into_iter()
            .flatten()
        {
            if seen.insert(js::to_string(child)) {
                out.push(child);
            }
        }
        next += 1;
    }
    out
}

/// Cuts the session right after `last_kept_id`; `None` keeps nothing.
pub fn truncate_session_after(
    db: &Connection,
    session_key: &str,
    last_kept_id: Option<&str>,
) -> Result<Truncated> {
    transaction(db, || {
        let mut select = db.prepare("SELECT id, parent_id FROM messages WHERE session_key = ?")?;
        let rows: Vec<Row> = select
            .query_map([session_key], |r| {
                Ok(Row {
                    id: r.get(0)?,
                    parent: r.get(1)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;

        let kept = last_kept_id.map(|id| Value::Text(id.into()));
        let kept = kept.unwrap_or(Value::Null);
        let start = rows
            .iter()
            .filter(|r| r.parent == kept)
            .map(|r| &r.id)
            .collect();
        let doomed = subtree(&rows, start);
        let mut out = Truncated {
            remaining_messages: rows.len(),
            ..Truncated::default()
        };
        if doomed.is_empty() {
            return Ok(out);
        }

        let mut delete = db.prepare("DELETE FROM messages WHERE id = ? AND session_key = ?")?;
        // Leaves first: `parent_id` references `id`.
        for id in doomed.iter().rev() {
            out.deleted_messages += delete.execute(params![id, session_key])?;
        }

        let mut branch =
            db.prepare("DELETE FROM active_branches WHERE session_key = ? AND parent_id = ?")?;
        for id in &doomed {
            out.deleted_branches += branch.execute(params![session_key, id])?;
        }
        if let Some(id) = last_kept_id {
            out.deleted_branches += branch.execute(params![session_key, id])?;
        }
        let gone: HashSet<String> = doomed.iter().map(|id| js::to_string(id)).collect();
        let roots_left = rows
            .iter()
            .any(|r| r.parent == Value::Null && !gone.contains(&js::to_string(&r.id)));
        if !roots_left {
            out.deleted_branches += branch.execute(params![session_key, "__root__"])?;
        }

        let mut marker = db.prepare(
            "DELETE FROM compaction_markers WHERE session_key = ? AND after_message_id = ?",
        )?;
        for id in &doomed {
            out.deleted_markers += marker.execute(params![session_key, id])?;
        }
        if !roots_left {
            out.deleted_markers += db.execute(
                "DELETE FROM compaction_markers WHERE session_key = ?",
                [session_key],
            )?;
        }

        out.remaining_messages = rows.len().saturating_sub(out.deleted_messages);
        Ok(out)
    })
}
