//! The counts of a card's sub-cards and comments, and who wrote on it last.

use std::collections::HashMap;

use super::core::*;
use crate::api::{Result, Task, TaskService};

/// `withSubtaskCounts`: what list and detail add to the cards.
pub(crate) fn with_subtask_counts(svc: &TaskService, mut tasks: Vec<Task>) -> Result<Vec<Task>> {
    if tasks.is_empty() {
        return Ok(tasks);
    }
    let ids = id_param(tasks.iter().map(|t| t.id.as_str()));
    let mut by_parent: HashMap<String, (i64, i64)> = HashMap::new();
    for r in rows(
        svc.db,
        "SELECT parent_task_id AS pid, COUNT(*) AS total, SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done \
         FROM tasks WHERE parent_task_id IN (SELECT value FROM json_each(?)) AND archived = 0 GROUP BY parent_task_id",
        &[&ids],
    )? {
        by_parent.insert(text(&r, "pid").unwrap_or_default(), (int(&r, "total").unwrap_or(0), int(&r, "done").unwrap_or(0)));
    }
    // `awaitsHumanSql(hasStage, "t")`: the CI column is not waiting for a person.
    let awaits = if has_column(svc.db, "tasks", "stage") {
        "(t.status = 'review' AND (t.stage IS NULL OR t.stage <> 'ci'))"
    } else {
        "t.status = 'review'"
    };
    let sql = format!(
        "WITH RECURSIVE d(root, id) AS (SELECT parent_task_id, id FROM tasks \
         WHERE parent_task_id IN (SELECT value FROM json_each(?)) AND archived = 0 \
         UNION SELECT d.root, t.id FROM tasks t JOIN d ON t.parent_task_id = d.id WHERE t.archived = 0) \
         SELECT d.root AS pid, COUNT(*) AS n FROM d JOIN tasks t ON t.id = d.id WHERE {awaits} GROUP BY d.root"
    );
    let mut in_review: HashMap<String, i64> = HashMap::new();
    for r in rows(svc.db, &sql, &[&ids]).unwrap_or_default() {
        in_review.insert(text(&r, "pid").unwrap_or_default(), int(&r, "n").unwrap_or(0));
    }
    let mut user_comments: HashMap<String, i64> = HashMap::new();
    for r in rows(
        svc.db,
        "SELECT task_id AS tid, COUNT(*) AS n FROM task_comments WHERE task_id IN (SELECT value FROM json_each(?)) \
         AND author = 'user' AND kind = 'comment' GROUP BY task_id",
        &[&ids],
    )? {
        user_comments.insert(text(&r, "tid").unwrap_or_default(), int(&r, "n").unwrap_or(0));
    }
    let mut actors: HashMap<String, (Option<String>, Option<String>)> = HashMap::new();
    // A range and not a LIKE: the range narrows the (task_id, author) index by both columns.
    let actor_sql = "WITH guest AS MATERIALIZED (SELECT rowid AS rid FROM task_comments \
         WHERE task_id IN (SELECT value FROM json_each(?)) AND author >= 'guest:' AND author < 'guest;') \
         SELECT g.tid AS tid, d.name AS device_name, p.display_name AS person_name FROM (\
         SELECT c.task_id AS tid, c.author AS author, row_number() OVER (PARTITION BY c.task_id ORDER BY c.created_at DESC, c.rowid ASC) AS rn \
         FROM task_comments c WHERE c.rowid IN (SELECT rid FROM guest)) g \
         JOIN devices d ON d.id = substr(g.author, 7) LEFT JOIN people p ON p.id = d.person_id WHERE g.rn = 1";
    for r in rows(svc.db, actor_sql, &[&ids]).unwrap_or_default() {
        actors.insert(text(&r, "tid").unwrap_or_default(), (text(&r, "person_name"), text(&r, "device_name")));
    }
    for t in &mut tasks {
        if let Some((total, done)) = by_parent.get(&t.id) {
            t.subtask_count = *total;
            t.subtask_done_count = *done;
        }
        t.subtask_review_count = in_review.get(&t.id).copied().filter(|n| *n != 0);
        t.user_comment_count = user_comments.get(&t.id).copied().unwrap_or(0);
        let (person, device) = actors.get(&t.id).cloned().unwrap_or_default();
        t.last_actor_person_name = Some(person);
        t.last_actor_device_name = Some(device);
    }
    Ok(tasks)
}
