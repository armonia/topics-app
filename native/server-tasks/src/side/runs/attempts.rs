//! Fan-out attempts (`server/services/task-attempts.ts`): rows only, and one
//! winner per task. Writes `task_attempts` and `task_no_local_check_reservations`.

use serde::{Deserialize, Serialize};
use topics_server_core::rusqlite::{params, types::ToSql, Connection, OptionalExtension, Row};

use crate::api::{Patch, Result};
use crate::ports::RunPorts;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskAttempt {
    pub id: String,
    pub task_id: String,
    pub idx: i64,
    pub topic_id: Option<String>,
    pub worktree_id: Option<String>,
    pub branch: Option<String>,
    pub model: Option<String>,
    pub state: String,
    pub commit: Option<String>,
    pub files_changed: Option<i64>,
    pub insertions: Option<i64>,
    pub deletions: Option<i64>,
    pub summary: Option<String>,
    pub error: Option<String>,
    pub agent_ms: i64,
    pub agent_tokens: i64,
    pub created_at: String,
    pub ended_at: Option<String>,
    pub selected_at: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BindAttemptPatch {
    #[serde(deserialize_with = "present")]
    pub topic_id: Patch<String>,
    #[serde(deserialize_with = "present")]
    pub worktree_id: Patch<String>,
    #[serde(deserialize_with = "present")]
    pub branch: Patch<String>,
    #[serde(deserialize_with = "present")]
    pub model: Patch<String>,
}

fn present<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Patch<String>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FinishAttemptPatch {
    /// `delivered` or `failed`.
    pub state: String,
    pub commit: Option<String>,
    pub files_changed: Option<i64>,
    pub insertions: Option<i64>,
    pub deletions: Option<i64>,
    pub summary: Option<String>,
    pub error: Option<String>,
    pub agent_ms: Option<i64>,
    pub agent_tokens: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct Selection {
    pub winner: TaskAttempt,
    pub losers: Vec<TaskAttempt>,
}

fn attempt(r: &Row) -> topics_server_core::rusqlite::Result<TaskAttempt> {
    Ok(TaskAttempt {
        id: r.get("id")?,
        task_id: r.get("task_id")?,
        idx: r.get("idx")?,
        topic_id: r.get("topic_id")?,
        worktree_id: r.get("worktree_id")?,
        branch: r.get("branch")?,
        model: r.get("model")?,
        state: r.get("state")?,
        commit: r.get("commit_sha")?,
        files_changed: r.get("files_changed")?,
        insertions: r.get("insertions")?,
        deletions: r.get("deletions")?,
        summary: r.get("summary")?,
        error: r.get("error")?,
        agent_ms: r.get::<_, Option<i64>>("agent_ms")?.unwrap_or(0),
        agent_tokens: r.get::<_, Option<i64>>("agent_tokens")?.unwrap_or(0),
        created_at: r.get("created_at")?,
        ended_at: r.get("ended_at")?,
        selected_at: r.get("selected_at")?,
    })
}

pub fn get(db: &Connection, id: &str) -> Result<Option<TaskAttempt>> {
    Ok(db.query_row("SELECT * FROM task_attempts WHERE id = ?", [id], attempt).optional()?)
}

pub fn list(db: &Connection, task_id: &str) -> Result<Vec<TaskAttempt>> {
    let mut statement = db.prepare("SELECT * FROM task_attempts WHERE task_id = ? ORDER BY idx ASC")?;
    let rows = statement.query_map([task_id], attempt)?.collect::<topics_server_core::rusqlite::Result<_>>()?;
    Ok(rows)
}

pub fn create(db: &Connection, ports: &dyn RunPorts, task_id: &str, idx: i64, model: Option<&str>) -> Result<Option<TaskAttempt>> {
    let id = ports.uuid();
    db.execute(
        "INSERT INTO task_attempts (id, task_id, idx, model, state, created_at)
         VALUES (?, ?, ?, ?, 'running', ?)",
        params![id, task_id, idx, model, ports.now()],
    )?;
    get(db, &id)
}

pub fn bind(db: &Connection, ports: &dyn RunPorts, id: &str, patch: &BindAttemptPatch) -> Result<Option<TaskAttempt>> {
    let mut sets = Vec::new();
    let mut values: Vec<&dyn ToSql> = Vec::new();
    for (column, value) in [("topic_id", &patch.topic_id), ("worktree_id", &patch.worktree_id), ("branch", &patch.branch), ("model", &patch.model)] {
        if let Some(value) = value {
            sets.push(format!("{column} = ?"));
            values.push(value);
        }
    }
    if sets.is_empty() {
        return get(db, id);
    }
    values.push(&id);
    db.execute(&format!("UPDATE task_attempts SET {} WHERE id = ?", sets.join(", ")), values.as_slice())?;
    if let Some(Some(topic)) = &patch.topic_id {
        if !topic.is_empty() {
            ports.mark_system_chat(db, topic, "attempt");
        }
    }
    get(db, id)
}

/// An attempt already selected or discarded does not change any more.
pub fn finish(db: &Connection, ports: &dyn RunPorts, id: &str, patch: &FinishAttemptPatch) -> Result<Option<TaskAttempt>> {
    let current = get(db, id)?;
    match &current {
        Some(a) if a.state != "selected" && a.state != "discarded" => {}
        _ => return Ok(current),
    }
    db.execute(
        "UPDATE task_attempts SET state = ?, commit_sha = ?, files_changed = ?, insertions = ?,
           deletions = ?, summary = ?, error = ?, agent_ms = ?, agent_tokens = ?, ended_at = ?
         WHERE id = ?",
        params![
            patch.state,
            patch.commit,
            patch.files_changed,
            patch.insertions,
            patch.deletions,
            patch.summary,
            patch.error,
            patch.agent_ms.unwrap_or(0),
            patch.agent_tokens.unwrap_or(0),
            ports.now(),
            id
        ],
    )?;
    let done = get(db, id)?;
    if let Some(value) = done.as_ref().and_then(|a| serde_json::to_value(a).ok()) {
        ports.attempt_finished(&value);
    }
    Ok(done)
}

pub fn running_count(db: &Connection, task_id: &str) -> Result<i64> {
    Ok(db.query_row("SELECT COUNT(*) AS n FROM task_attempts WHERE task_id = ? AND state = 'running'", [task_id], |r| r.get(0))?)
}

/// `selected` to the winner and `discarded` to the others, in one transaction.
/// `None` when the attempt is not of this task.
pub fn select(db: &Connection, ports: &dyn RunPorts, task_id: &str, attempt_id: &str) -> Result<Option<Selection>> {
    match get(db, attempt_id)? {
        Some(target) if target.task_id == task_id => {}
        _ => return Ok(None),
    }
    let now = ports.now();
    super::tab_persist::immediate(db, || {
        db.execute("UPDATE task_attempts SET state = 'discarded' WHERE task_id = ? AND id != ? AND state != 'discarded'", [task_id, attempt_id])?;
        db.execute("UPDATE task_attempts SET state = 'selected', selected_at = ? WHERE id = ?", [now.as_str(), attempt_id])?;
        Ok(())
    })?;
    let (winners, losers): (Vec<_>, Vec<_>) = list(db, task_id)?.into_iter().partition(|a| a.id == attempt_id);
    Ok(winners.into_iter().next().map(|winner| Selection { winner, losers }))
}

pub fn clear(db: &Connection, task_id: &str) -> Result<()> {
    db.execute("DELETE FROM task_attempts WHERE task_id = ?", [task_id])?;
    Ok(())
}

pub fn set_no_local_checks_reservation(db: &Connection, task_id: &str, reservation_gb: Option<f64>) -> Result<()> {
    match reservation_gb {
        None => db.execute("DELETE FROM task_no_local_check_reservations WHERE task_id = ?", [task_id])?,
        Some(gb) => db.execute(
            "INSERT INTO task_no_local_check_reservations (task_id, reservation_gb) VALUES (?, ?)
           ON CONFLICT(task_id) DO UPDATE SET reservation_gb = excluded.reservation_gb",
            params![task_id, gb],
        )?,
    };
    Ok(())
}

pub fn no_local_checks_reservation(db: &Connection, task_id: &str) -> Result<Option<f64>> {
    Ok(db
        .query_row("SELECT reservation_gb FROM task_no_local_check_reservations WHERE task_id = ?", [task_id], |r| r.get::<_, Option<f64>>(0))
        .optional()?
        .flatten())
}

pub fn no_local_checks_reservation_task_ids(db: &Connection) -> Result<Vec<String>> {
    let mut statement = db.prepare("SELECT task_id FROM task_no_local_check_reservations")?;
    let rows = statement.query_map([], |r| r.get(0))?.collect::<topics_server_core::rusqlite::Result<_>>()?;
    Ok(rows)
}

pub fn clear_inactive_no_local_checks_reservations(db: &Connection) -> Result<()> {
    db.execute(
        "DELETE FROM task_no_local_check_reservations
          WHERE task_id IN (SELECT id FROM tasks WHERE status != 'in_progress')",
        [],
    )?;
    Ok(())
}
