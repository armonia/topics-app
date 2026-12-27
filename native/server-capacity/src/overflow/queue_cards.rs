//! The narrow read of the dispatch queue (`server/services/tasks/queue-cards.ts`).

use serde::Serialize;
use topics_server_core::rusqlite::{Connection, Result, Row};

use crate::ports::CardWords;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueCard {
    pub id: String,
    pub project_id: String,
    pub text: String,
    pub priority: i64,
    pub created_at: String,
    pub model: Option<String>,
    pub topics_routing: Option<bool>,
    pub assigned_topic_id: Option<String>,
    pub dispatch_state: Option<String>,
    pub dispatch_error: Option<String>,
    pub dispatch_attempts: i64,
    pub dispatch_deferred_until: Option<String>,
    pub dispatch_weight: Option<String>,
    pub blocked_by_task_id: Option<String>,
    pub reuse_blocker_context: bool,
    pub queueable: bool,
}

fn flag(row: &Row<'_>, column: &str) -> Result<Option<bool>> {
    Ok(row.get::<_, Option<i64>>(column)?.map(|n| n != 0))
}

pub fn read_queue_cards(db: &Connection, ids: &[String], words: &dyn CardWords) -> Result<Vec<QueueCard>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut query = db.prepare(
        "SELECT id, project_id, text, status, priority, created_at, model, topics_routing, assigned_topic_id,
                dispatch_state, dispatch_error, dispatch_attempts, dispatch_deferred_until, dispatch_weight,
                blocked_by_task_id, reuse_blocker_context, parent_task_id, archived
           FROM tasks WHERE id IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC",
    )?;
    let rows = query.query_map([serde_json::json!(ids).to_string()], |row| {
        let status: String = row.get("status")?;
        let parent: Option<String> = row.get("parent_task_id")?;
        Ok(QueueCard {
            id: row.get("id")?,
            project_id: row.get("project_id")?,
            text: row.get("text")?,
            priority: row.get("priority")?,
            created_at: row.get("created_at")?,
            model: row.get("model")?,
            topics_routing: flag(row, "topics_routing")?,
            assigned_topic_id: row.get("assigned_topic_id")?,
            dispatch_state: row.get("dispatch_state")?,
            dispatch_error: row.get("dispatch_error")?,
            dispatch_attempts: row.get::<_, Option<i64>>("dispatch_attempts")?.unwrap_or(0),
            dispatch_deferred_until: row.get("dispatch_deferred_until")?,
            dispatch_weight: words.weight(row.get::<_, Option<String>>("dispatch_weight")?.as_deref()),
            blocked_by_task_id: row.get("blocked_by_task_id")?,
            reuse_blocker_context: flag(row, "reuse_blocker_context")?.unwrap_or(false),
            queueable: status == "todo" && parent.is_none() && !flag(row, "archived")?.unwrap_or(false),
        })
    })?;
    rows.collect()
}
