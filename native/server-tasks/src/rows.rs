//! The writes of `tasks` that other parts of the server make on a row outside a
//! [`TaskService`](crate::api::TaskService) method. They live here, in the
//! crate that owns the table, so that a rule of a card is written once; the
//! test `server-core/tests/single_writer.rs` fails when a statement on `tasks`
//! appears anywhere else.

use topics_server_core::rusqlite::{self, params, types::Value as Sql, Connection};

/// The chat a card runs in, and its model when one is given.
pub fn bind_chat(db: &Connection, task_id: &str, topic_id: &str, model: Option<&str>) -> rusqlite::Result<usize> {
    db.execute("UPDATE tasks SET assigned_topic_id = ?, model = COALESCE(?, model) WHERE id = ?", params![topic_id, model, task_id])
}

/// A pin with no expiry is lifted; one with a date is left to run out.
pub fn clear_open_pin(db: &Connection, task_id: &str, at: &str) -> rusqlite::Result<usize> {
    db.execute("UPDATE tasks SET stay_local = 0, updated_at = ? WHERE id = ? AND stay_local = 1 AND stay_local_until IS NULL", params![at, task_id])
}

pub fn touch(db: &Connection, task_id: &str, at: &str) -> rusqlite::Result<usize> {
    db.execute("UPDATE tasks SET updated_at = ? WHERE id = ?", [at, task_id])
}

pub fn set_wait(db: &Connection, task_id: &str, reason: &str, since: &str) -> rusqlite::Result<usize> {
    db.execute("UPDATE tasks SET wait_reason = ?, wait_since = ?, wait_streak = 0 WHERE id = ?", [reason, since, task_id])
}

/// The delivery's wait on the pull request CI: its key and deadline, or none.
pub fn set_review_wait(db: &Connection, task_id: &str, wait: Option<(&str, &str)>) -> rusqlite::Result<usize> {
    let (key, until) = wait.map_or((None, None), |(key, until)| (Some(key), Some(until)));
    db.execute("UPDATE tasks SET review_wait_key = ?2, review_wait_until = ?3 WHERE id = ?1", params![task_id, key, until])
}

pub fn clear_wait_and_checks(db: &Connection, task_id: &str) -> rusqlite::Result<usize> {
    db.execute("UPDATE tasks SET wait_reason = NULL, wait_since = NULL, wait_streak = 0, checks_state = NULL, checks_commit = NULL WHERE id = ?", [task_id])
}

pub fn set_ci_after(db: &Connection, task_id: &str, mark: Option<&str>) -> rusqlite::Result<usize> {
    db.execute("UPDATE tasks SET ci_after = ? WHERE id = ?", params![mark, task_id])
}

pub fn leave_ci_stage(db: &Connection, task_id: &str) -> rusqlite::Result<usize> {
    db.execute("UPDATE tasks SET stage = NULL WHERE id = ? AND stage = 'ci'", [task_id])
}

/// The first chat of a card's channel stays.
pub fn link_channel_topic(db: &Connection, task_id: &str, topic_id: &str) -> rusqlite::Result<usize> {
    db.execute("UPDATE tasks SET channel_topic_id = ? WHERE id = ? AND channel_topic_id IS NULL", [topic_id, task_id])
}

/// A card waiting for mail goes back in the queue, only if it still waits for that.
pub fn requeue_waiting(db: &Connection, task_id: &str, wait_reason: &str, at: &str) -> rusqlite::Result<bool> {
    let changed = db.execute(
        "UPDATE tasks SET dispatch_deferred_until = NULL, dispatch_state = 'queued', dispatch_error = NULL, wait_reason = NULL, wait_streak = 0, \
         wait_since = NULL, updated_at = ? WHERE id = ? AND status = 'todo' AND wait_reason = ?",
        [at, task_id, wait_reason],
    )?;
    Ok(changed == 1)
}

/// Who reopened a card that was delivered; a person's mark is not overwritten by
/// anything else.
pub fn mark_reopened(db: &Connection, task_id: &str, from: &str, actor: &str, by: &str, at: &str) -> rusqlite::Result<usize> {
    let done = if from == "done" { "done_actor = NULL, " } else { "" };
    let keep = if actor == "human" { "" } else { " AND (reopened_actor IS NULL OR reopened_actor <> 'human')" };
    db.execute(&format!("UPDATE tasks SET {done}reopened_at = ?1, reopened_by = ?2, reopened_actor = ?3 WHERE id = ?4{keep}"), [at, by, actor, task_id])
}

/// `setLandIntent({ who: null })`.
pub fn clear_land_intent(db: &Connection, task_id: &str, at: &str) -> rusqlite::Result<usize> {
    db.execute(
        "UPDATE tasks SET land_intent = NULL, land_intent_at = NULL, land_intent_commit = NULL, \
         stage = CASE WHEN stage = 'ci' THEN NULL ELSE stage END, updated_at = ? WHERE id = ?",
        [at, task_id],
    )
}

/// The statement that writes `set` on one card, only while `only_if` still
/// holds. Column names come from code, never from a request.
pub fn update_statement(task_id: &str, set: Vec<(&str, Sql)>, only_if: Vec<(&str, Sql)>) -> (String, Vec<Sql>) {
    let columns = set.iter().map(|(column, _)| format!("{column} = ?")).collect::<Vec<_>>().join(", ");
    let held: String = only_if.iter().map(|(column, _)| format!(" AND {column} IS ?")).collect();
    let mut values: Vec<Sql> = set.into_iter().map(|(_, value)| value).collect();
    values.push(Sql::Text(task_id.to_string()));
    values.extend(only_if.into_iter().map(|(_, value)| value));
    (format!("UPDATE tasks SET {columns} WHERE id = ?{held}"), values)
}

pub fn reparent_children_statement(from: &str, to: &str, at: &str) -> (String, Vec<Sql>) {
    ("UPDATE tasks SET parent_task_id = ?, updated_at = ? WHERE parent_task_id = ?".into(), texts(&[to, at, from]))
}

/// The cards waiting on `from` wait on `to`, but for those in `except`.
pub fn repoint_waits_statement(from: &str, to: &str, except: &[&str], at: &str) -> (String, Vec<Sql>) {
    let marks = vec!["?"; except.len()].join(", ");
    let mut values = texts(&[to, at, from]);
    values.extend(texts(except));
    (format!("UPDATE tasks SET blocked_by_task_id = ?, updated_at = ? WHERE blocked_by_task_id = ? AND archived = 0 AND id NOT IN ({marks})"), values)
}

/// A card and everything under it leaves the board, and the queue.
pub fn archive_subtree_statement(task_id: &str, at: &str) -> (String, Vec<Sql>) {
    let sql = "WITH RECURSIVE subtree(id) AS (SELECT id FROM tasks WHERE id = ? UNION ALL SELECT t.id FROM tasks t JOIN subtree s ON t.parent_task_id = s.id) \
               UPDATE tasks SET archived = 1, updated_at = ?, dispatch_state = CASE WHEN dispatch_state = 'queued' THEN NULL ELSE dispatch_state END \
               WHERE id IN (SELECT id FROM subtree)";
    (sql.into(), texts(&[task_id, at]))
}

pub fn mark_review_person(db: &Connection, task_id: &str, commit: &str) -> rusqlite::Result<usize> {
    db.execute("UPDATE tasks SET ai_review_person_commit = ? WHERE id = ?", [commit, task_id])
}

/// `markPersonLook`: the automatic land leaves this delivered commit to a person.
/// One line per commit; `false` when it was already there.
pub fn mark_person_look(db: &Connection, task_id: &str, commit: &str, at: &str) -> rusqlite::Result<bool> {
    if commit.is_empty() || !topics_server_core::step_owners::has_tables(db)? {
        return Ok(false);
    }
    let added = db.execute(
        "INSERT INTO card_step_log (card_id, step, owner, actor, quote, at) SELECT ?1, 'person_look', 'person', 'system', ?2, ?3 \
         WHERE NOT EXISTS (SELECT 1 FROM card_step_log WHERE card_id = ?1 AND step = 'person_look' AND quote = ?2)",
        [task_id, commit, at],
    )?;
    if added > 0 {
        touch(db, task_id, at)?;
    }
    Ok(added > 0)
}

pub fn stamp_review_pass(db: &Connection, task_id: &str, at: &str) -> rusqlite::Result<usize> {
    db.execute("UPDATE tasks SET ai_review_reminded_at = ? WHERE id = ?", [at, task_id])
}

/// The question a delivery leaves for the person, out of whatever stage it was in.
pub fn set_delivery_ask(db: &Connection, task_id: &str, ask: Option<&str>, class: Option<&str>) -> rusqlite::Result<usize> {
    db.execute("UPDATE tasks SET stage = NULL, human_ask = ?, human_ask_class = ?, human_ask_by = NULL WHERE id = ?", params![ask, class, task_id])
}

fn texts(values: &[&str]) -> Vec<Sql> {
    values.iter().map(|value| Sql::Text((*value).to_string())).collect()
}
