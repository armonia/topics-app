//! `server/services/task-worktree.ts`, `worktree-task-idle.ts` and
//! `worktree-task-of.ts`: from a card to its worktree and back.

use std::time::UNIX_EPOCH;

use serde::Serialize;
use topics_server_core::rusqlite::{Connection, OptionalExtension};

use super::text::date_ms;
use crate::api::Result;
use crate::ports::CardPorts;

pub struct TaskWorktreeDeps<'a, W> {
    /// `(assignedTopicId, machineId)` of a card.
    pub task: &'a dyn Fn(&str) -> Option<(Option<String>, Option<String>)>,
    pub topic_worktree_id: &'a dyn Fn(&str) -> Option<String>,
    pub worktree: &'a dyn Fn(&str) -> Option<W>,
    /// `Err` is ignored: the fallback is best effort.
    pub last_attempt_worktree_id: &'a dyn Fn(&str) -> std::result::Result<Option<String>, String>,
    pub local_machine_id: &'a dyn Fn() -> Option<String>,
}

fn filled(v: Option<String>) -> Option<String> {
    v.filter(|s| !s.is_empty())
}

pub fn worktree_of_task<W>(deps: &TaskWorktreeDeps<W>, task_id: &str) -> Option<W> {
    let (topic, machine) = (deps.task)(task_id).unwrap_or_default();
    if let Some(worktree) = filled(topic).and_then(|t| filled((deps.topic_worktree_id)(&t))) {
        return (deps.worktree)(&worktree);
    }
    if let Some(machine) = filled(machine) {
        if Some(machine) != (deps.local_machine_id)() {
            return None;
        }
    }
    let worktree = filled((deps.last_attempt_worktree_id)(task_id).ok()?)?;
    (deps.worktree)(&worktree)
}

/// When the transcript of a card's session last changed, epoch milliseconds.
pub fn transcript_mtime(db: &Connection, ports: &dyn CardPorts, topic_id: &str) -> Option<i64> {
    let text = |sql: &str, key: &str| db.query_row(sql, [key], |r| r.get::<_, Option<String>>(0)).optional().ok().flatten().flatten();
    let session = filled(text("SELECT session_key FROM topics WHERE id = ?1", topic_id))?;
    let claude = filled(text("SELECT claude_session_id FROM claude_code_sessions WHERE session_key = ?1", &session))?;
    let path = ports.transcript_file(&session, &claude)?;
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    Some(modified.duration_since(UNIX_EPOCH).ok()?.as_millis() as i64)
}

/// Days since anyone did something on the card; `None` when nothing tells.
pub fn task_idle_days(db: &Connection, task_id: &str, transcript_at: Option<&dyn Fn(&str) -> Option<i64>>, now_ms: i64) -> Option<f64> {
    let row = db
        .query_row(
            "SELECT (SELECT MAX(created_at) FROM task_comments
                       WHERE task_id = t.id AND COALESCE(kind, 'comment') NOT IN ('service', 'status')),
                    (SELECT MAX(m.timestamp) FROM messages m
                       JOIN topics tp ON tp.session_key = m.session_key
                      WHERE tp.id = t.assigned_topic_id),
                    t.assigned_topic_id
               FROM tasks t WHERE t.id = ?1",
            [task_id],
            |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?)),
        )
        .optional();
    let (comment_at, message_at, topic) = match row {
        Ok(row) => row?,
        Err(error) => {
            eprintln!("[worktree-gc] idleDays failed: {error}");
            return None;
        }
    };
    let mut votes = vec![comment_at.as_deref().and_then(date_ms), message_at.as_deref().and_then(date_ms)];
    let attempt: Option<Option<String>> = db
        .query_row("SELECT MAX(MAX(COALESCE(ended_at, ''), COALESCE(created_at, ''))) FROM task_attempts WHERE task_id = ?1", [task_id], |r| r.get(0))
        .ok();
    votes.push(attempt.flatten().as_deref().and_then(date_ms));
    if let (Some(topic), Some(at)) = (filled(topic), transcript_at) {
        votes.push(at(&topic));
    }
    let last = votes.into_iter().flatten().fold(0, i64::max);
    (last != 0).then(|| (now_ms - last) as f64 / 86_400_000.0)
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeTask {
    pub task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived: Option<bool>,
}

pub fn task_of_worktree(db: &Connection, worktree_id: &str) -> Result<WorktreeTask> {
    type Row = (Option<String>, Option<String>, Option<i64>);
    let row = |r: &topics_server_core::rusqlite::Row| -> topics_server_core::rusqlite::Result<Row> { Ok((r.get(0)?, r.get(1)?, r.get(2)?)) };
    let topic: Option<Option<String>> = db.query_row("SELECT id FROM topics WHERE worktree_id = ?1 LIMIT 1", [worktree_id], |r| r.get(0)).optional()?;
    let mut task = match filled(topic.flatten()) {
        Some(topic) => db.query_row("SELECT id, status, archived FROM tasks WHERE assigned_topic_id = ?1 LIMIT 1", [topic], row).optional()?,
        None => None,
    };
    if !task.as_ref().is_some_and(|t| t.0.as_deref().is_some_and(|i| !i.is_empty())) {
        // The attempts table is absent on old hosts.
        task = db
            .query_row(
                "SELECT t.id, t.status, t.archived FROM task_attempts a JOIN tasks t ON t.id = a.task_id \
                 WHERE a.worktree_id = ?1 AND a.state <> 'discarded' ORDER BY a.created_at DESC LIMIT 1",
                [worktree_id],
                row,
            )
            .optional()
            .unwrap_or(None);
    }
    Ok(match task {
        Some((Some(id), status, archived)) if !id.is_empty() => {
            WorktreeTask { task_id: Some(id), status: Some(status.unwrap_or_else(|| "todo".into())), archived: Some(archived.unwrap_or(0) != 0) }
        }
        _ => WorktreeTask { task_id: None, status: None, archived: None },
    })
}
