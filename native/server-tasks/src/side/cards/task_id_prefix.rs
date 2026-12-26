//! `server/lib/task-id-prefix.ts`: a short id names a card only when it is the
//! only one starting that way.

use serde::Serialize;
use topics_server_core::rusqlite::{params_from_iter, Connection};

use super::text;
use crate::api::Result;

const MIN_TASK_ID_PREFIX: usize = 8;

#[derive(Debug, Serialize)]
pub struct TaskIdCandidate {
    pub id: String,
    pub text: String,
    pub status: String,
}

#[derive(Debug, Serialize)]
pub struct TaskIdConflict {
    pub error: String,
    pub code: &'static str,
    pub candidates: Vec<TaskIdCandidate>,
}

/// `{ id }` or `{ conflict }`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TaskIdRef {
    Id(String),
    Conflict(TaskIdConflict),
}

pub fn resolve_task_id_ref(db: &Connection, reference: &str, project_id: Option<&str>) -> Result<TaskIdRef> {
    if text::len(reference) < MIN_TASK_ID_PREFIX {
        return Ok(TaskIdRef::Id(reference.into()));
    }
    let project = project_id.filter(|p| !p.is_empty());
    let scope = if project.is_some() { " AND project_id = ?" } else { "" };
    let mut like = String::new();
    for c in reference.chars() {
        if matches!(c, '\\' | '%' | '_') {
            like.push('\\');
        }
        like.push(c);
    }
    like.push('%');
    let params: Vec<&str> = std::iter::once(like.as_str()).chain(project).collect();
    let mut query = db.prepare(&format!("SELECT id, text, status FROM tasks WHERE id LIKE ? ESCAPE '\\'{scope} ORDER BY created_at DESC, id"))?;
    let mut candidates = query
        .query_map(params_from_iter(params), |r| Ok(TaskIdCandidate { id: r.get(0)?, text: r.get(1)?, status: r.get(2)? }))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(match candidates.len() {
        0 => TaskIdRef::Id(reference.into()),
        1 => TaskIdRef::Id(candidates.remove(0).id),
        _ => {
            let listed = candidates.iter().map(|c| format!("{} [{}] «{}»", c.id, c.status, c.text)).collect::<Vec<_>>().join("; ");
            TaskIdRef::Conflict(TaskIdConflict { error: format!("task id prefix {reference} is ambiguous: {listed}"), code: "ambiguous_task_id", candidates })
        }
    })
}
