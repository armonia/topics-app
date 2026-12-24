//! `server/services/agent-census.ts`: how many agents are alive on this
//! machine. Read-only.

use serde::Serialize;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension, Params};

const LIVE_DISPATCH_STATES: &str = "('starting','working')";
const PARENT_ALIVE: &str = "t.status = 'in_progress' AND t.archived = 0";

pub const TOPIC_SESSION_KEY_PREFIX: &str = "topic:";
pub const TOPIC_SESSION_KEY_ID_CHARS: usize = 8;

/// The session key of a task's chat: `topic:` and the first 8 characters
/// (UTF-16 code units) of the id.
pub fn topic_session_key(topic_id: &str) -> String {
    let head: Vec<u16> = topic_id.encode_utf16().take(TOPIC_SESSION_KEY_ID_CHARS).collect();
    format!("{TOPIC_SESSION_KEY_PREFIX}{}", String::from_utf16_lossy(&head))
}

/// SQL: does the session key in `key_expr` address the topic id in `id_expr`?
/// Both are column or parameter names of this crate, never input.
pub fn topic_session_key_matches_sql(key_expr: &str, id_expr: &str) -> String {
    format!(
        "({key_expr} = '{TOPIC_SESSION_KEY_PREFIX}' || substr({id_expr}, 1, {TOPIC_SESSION_KEY_ID_CHARS})
        OR {key_expr} = '{TOPIC_SESSION_KEY_PREFIX}' || {id_expr})"
    )
}

fn is_topic_key() -> String {
    format!("ts.parent_session_key LIKE '{TOPIC_SESSION_KEY_PREFIX}%'")
}

fn owned_by_task() -> String {
    format!(
        "EXISTS (
  SELECT 1 FROM tasks t
   WHERE t.assigned_topic_id IS NOT NULL
     AND {})",
        topic_session_key_matches_sql("ts.parent_session_key", "t.assigned_topic_id")
    )
}

/// A card that names a paired computer spends no process here.
pub const RUNS_HERE_SQL: &str =
    "NOT EXISTS (SELECT 1 FROM machines m WHERE m.id = tasks.machine_id AND m.base_url IS NOT NULL)";

fn count(db: &Connection, sql: &str, args: impl Params) -> rusqlite::Result<i64> {
    db.query_row(sql, args, |r| r.get(0))
}

pub fn dispatched_task_count(db: &Connection, project_id: Option<&str>) -> rusqlite::Result<i64> {
    let scope = |project: &str| {
        format!(
            "SELECT COUNT(*) AS c FROM tasks
        WHERE {project}status = 'in_progress'
          AND dispatch_state IN {LIVE_DISPATCH_STATES} AND archived = 0 AND {RUNS_HERE_SQL}"
        )
    };
    match project_id.filter(|p| !p.is_empty()) {
        Some(project) => count(db, &scope("project_id = ? AND "), [project]),
        None => count(db, &scope(""), []),
    }
}

pub fn board_child_count(db: &Connection, project_id: Option<&str>) -> rusqlite::Result<i64> {
    let project = project_id.filter(|p| !p.is_empty());
    let scope = if project.is_some() { "AND t.project_id = ?" } else { "" };
    let sql = format!(
        "SELECT COUNT(*) AS c
                 FROM terminal_sessions ts
                WHERE ts.status = 'active'
                  AND {}
                  AND EXISTS (
                        SELECT 1 FROM tasks t
                         WHERE t.assigned_topic_id IS NOT NULL
                           AND {}
                           AND {PARENT_ALIVE}
                           {scope})",
        is_topic_key(),
        topic_session_key_matches_sql("ts.parent_session_key", "t.assigned_topic_id")
    );
    match project {
        Some(project) => count(db, &sql, [project]),
        None => count(db, &sql, []),
    }
}

/// Dispatched tasks plus their live children.
pub fn live_agent_count(db: &Connection, project_id: Option<&str>) -> rusqlite::Result<i64> {
    Ok(dispatched_task_count(db, project_id)? + board_child_count(db, project_id)?)
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BoardTask {
    pub task_id: String,
    pub project_id: String,
    pub topic_id: String,
    pub is_child: bool,
}

/// The board task a session belongs to.
pub fn board_task_for_session(db: &Connection, session_key: &str) -> rusqlite::Result<Option<BoardTask>> {
    let by_key = |key: &str, is_child: bool| -> rusqlite::Result<Option<BoardTask>> {
        let sql = format!(
            "SELECT id, project_id, assigned_topic_id FROM tasks
          WHERE assigned_topic_id IS NOT NULL AND archived = 0
            AND {}
          LIMIT 1",
            topic_session_key_matches_sql("$key", "assigned_topic_id")
        );
        let row = db
            .query_row(&sql, rusqlite::named_params! { "$key": key }, |r| {
                Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?))
            })
            .optional()?;
        let full = |v: Option<String>| v.filter(|v| !v.is_empty());
        Ok(row.and_then(|(id, project, topic)| {
            Some(BoardTask { task_id: full(id)?, project_id: full(project)?, topic_id: full(topic)?, is_child })
        }))
    };
    if session_key.starts_with(TOPIC_SESSION_KEY_PREFIX) {
        return by_key(session_key, false);
    }
    let parent: Option<String> = db
        .query_row("SELECT parent_session_key FROM terminal_sessions WHERE id = ?", [session_key], |r| r.get(0))
        .optional()?
        .flatten();
    match parent.filter(|p| p.starts_with(TOPIC_SESSION_KEY_PREFIX)) {
        Some(parent) => by_key(&parent, true),
        None => Ok(None),
    }
}

fn ids(db: &Connection, sql: &str) -> rusqlite::Result<Vec<String>> {
    let mut statement = db.prepare(sql)?;
    let rows = statement.query_map([], |r| r.get::<_, Option<String>>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows.into_iter().flatten().filter(|id| !id.is_empty()).collect())
}

/// Children whose task has no live agent any more.
pub fn orphan_board_child_sessions(db: &Connection) -> rusqlite::Result<Vec<String>> {
    ids(
        db,
        &format!(
            "SELECT ts.id AS id
         FROM terminal_sessions ts
        WHERE ts.status = 'active'
          AND {}
          AND {}
          AND NOT EXISTS (
                SELECT 1 FROM tasks t
                 WHERE t.assigned_topic_id IS NOT NULL
                   AND {}
                   AND {PARENT_ALIVE})",
            is_topic_key(),
            owned_by_task(),
            topic_session_key_matches_sql("ts.parent_session_key", "t.assigned_topic_id")
        ),
    )
}

/// Children of a plain chat whose topic is gone or archived.
pub fn orphan_chat_child_sessions(db: &Connection) -> rusqlite::Result<Vec<String>> {
    ids(
        db,
        &format!(
            "SELECT ts.id AS id
         FROM terminal_sessions ts
        WHERE ts.status = 'active'
          AND {}
          AND NOT EXISTS (
                SELECT 1 FROM topics tp
                 WHERE {}
                   AND tp.archived = 0)
          AND NOT {}",
            is_topic_key(),
            topic_session_key_matches_sql("ts.parent_session_key", "tp.id"),
            owned_by_task()
        ),
    )
}

/// Every child left without a parent.
pub fn orphan_child_sessions(db: &Connection) -> rusqlite::Result<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for id in orphan_board_child_sessions(db)?.into_iter().chain(orphan_chat_child_sessions(db)?) {
        if !out.contains(&id) {
            out.push(id);
        }
    }
    Ok(out)
}

/// What can stop a board session from opening a child.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpawnRefusal {
    pub ok: bool,
    /// "cap", "machine" or "depth".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub live: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cap: Option<f64>,
    /// Present for "machine" only, and may be null there.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_by: Option<Option<String>>,
}

/// The machine's verdict when the board runs "by resources".
#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Admission {
    pub admit: bool,
    pub blocked_by: Option<String>,
}

fn refusal(code: Option<&'static str>) -> SpawnRefusal {
    SpawnRefusal { ok: code.is_none(), code, live: None, cap: None, blocked_by: None }
}

/// `resources`: `Some` when the board runs by resources; the inner `None` is a
/// machine that cannot be measured.
pub fn board_spawn_refusal(
    db: &Connection,
    parent_session_key: &str,
    cap: f64,
    resources: Option<Option<&Admission>>,
) -> rusqlite::Result<SpawnRefusal> {
    let Some(owner) = board_task_for_session(db, parent_session_key)? else { return Ok(refusal(None)) };
    if owner.is_child {
        return Ok(refusal(Some("depth")));
    }
    if let Some(admission) = resources {
        return Ok(match admission {
            Some(a) if !a.admit => SpawnRefusal { blocked_by: Some(a.blocked_by.clone()), ..refusal(Some("machine")) },
            _ => refusal(None),
        });
    }
    let live = live_agent_count(db, None)?;
    let floored = cap.floor();
    let cap = if floored.is_nan() || floored == 0.0 { 1.0 } else { floored }.max(1.0);
    if live as f64 >= cap {
        return Ok(SpawnRefusal { live: Some(live), cap: Some(cap), ..refusal(Some("cap")) });
    }
    Ok(refusal(None))
}
