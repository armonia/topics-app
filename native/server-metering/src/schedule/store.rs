//! Row shapes of `scheduled_jobs` and `scheduled_job_runs`. The stored JSON is
//! kept as written (`Value`), so it leaves again with the same keys and order.

use serde_json::Value;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension, Params, Row};

use crate::schedule::api::JobSchedule;
use crate::schedule::time::parse_date;

/// Every error of this area that is not a refusal: the text of what threw.
pub type Fail = String;

pub fn said(error: rusqlite::Error) -> Fail {
    error.to_string()
}

macro_rules! row {
    ($name:ident { $($field:ident: $type:ty,)* }) => {
        #[derive(Debug, Clone)]
        pub struct $name { $(pub $field: $type,)* }
        impl $name {
            pub fn read(row: &Row) -> rusqlite::Result<$name> {
                Ok($name { $($field: row.get(stringify!($field))?,)* })
            }
        }
    };
}

row!(JobRow {
    id: String,
    name: String,
    project_id: Option<String>,
    schedule_json: String,
    action_json: String,
    deliver_json: Option<String>,
    policy_json: String,
    enabled: i64,
    next_run_at: Option<String>,
    next_run_zone: Option<String>,
    created_by: String,
    created_at: String,
    updated_at: String,
    deleted_at: Option<String>,
    awaiting_owner: i64,
    deliver_since: Option<String>,
    shadow: i64,
});

row!(RunRow {
    id: String,
    job_id: String,
    occurrence_key: String,
    scheduled_for: String,
    status: String,
    cause: Option<String>,
    reason: Option<String>,
    missed_count: i64,
    task_id: Option<String>,
    process_ref: Option<String>,
    created_at: String,
    started_at: Option<String>,
    finished_at: Option<String>,
    exit_code: Option<i64>,
    stdout_tail: Option<String>,
    stderr_tail: Option<String>,
    action_json: Option<String>,
    workflow_json: Option<String>,
});

/// A job with its JSON read.
#[derive(Debug, Clone)]
pub struct Job {
    pub id: String,
    pub name: String,
    pub project_id: Option<String>,
    /// As stored.
    pub schedule_value: Value,
    pub schedule: JobSchedule,
    pub action: Value,
    pub policy: Value,
    pub enabled: bool,
    pub next_run_at: Option<i64>,
    pub deleted: bool,
    pub shadow: bool,
}

impl Job {
    /// `command`, `agent`, `card` or `workflow`.
    pub fn kind(&self) -> &str {
        self.action["kind"].as_str().unwrap_or("undefined")
    }

    pub fn is_at(&self) -> bool {
        matches!(self.schedule, JobSchedule::At { .. })
    }
}

fn json_of(text: &str) -> Result<Value, Fail> {
    serde_json::from_str(text).map_err(|e| format!("JSON Parse error: {e}"))
}

pub fn parse_job(row: &JobRow) -> Result<Job, Fail> {
    let schedule_value = json_of(&row.schedule_json)?;
    let schedule = serde_json::from_value(schedule_value.clone()).map_err(|e| format!("Invalid stored schedule: {e}"))?;
    let next_run_at = match row.next_run_at.as_deref().filter(|t| !t.is_empty()) {
        Some(text) => Some(parse_date(text, "UTC").ok_or("Invalid time value")?),
        None => None,
    };
    Ok(Job {
        id: row.id.clone(),
        name: row.name.clone(),
        project_id: row.project_id.clone(),
        schedule_value,
        schedule,
        action: json_of(&row.action_json)?,
        policy: json_of(&row.policy_json)?,
        enabled: row.enabled == 1,
        next_run_at,
        deleted: row.deleted_at.as_deref().is_some_and(|d| !d.is_empty()),
        shadow: row.shadow == 1,
    })
}

pub fn all<T>(db: &Connection, sql: &str, params: impl Params, read: fn(&Row) -> rusqlite::Result<T>) -> Result<Vec<T>, Fail> {
    let mut statement = db.prepare_cached(sql).map_err(said)?;
    let rows = statement.query_map(params, read).map_err(said)?;
    rows.collect::<rusqlite::Result<Vec<T>>>().map_err(said)
}

pub fn one<T>(db: &Connection, sql: &str, params: impl Params, read: fn(&Row) -> rusqlite::Result<T>) -> Result<Option<T>, Fail> {
    let mut statement = db.prepare_cached(sql).map_err(said)?;
    statement.query_row(params, read).optional().map_err(said)
}

pub fn run(db: &Connection, sql: &str, params: impl Params) -> Result<usize, Fail> {
    let mut statement = db.prepare_cached(sql).map_err(said)?;
    statement.execute(params).map_err(said)
}

pub fn exists(db: &Connection, sql: &str, params: impl Params) -> Result<bool, Fail> {
    Ok(one(db, sql, params, |_| Ok(()))?.is_some())
}

pub fn job_row(db: &Connection, id: &str) -> Result<Option<JobRow>, Fail> {
    one(db, "SELECT * FROM scheduled_jobs WHERE id = ?", [id], JobRow::read)
}

pub fn job(db: &Connection, id: &str) -> Result<Option<Job>, Fail> {
    job_row(db, id)?.map(|row| parse_job(&row)).transpose()
}

pub fn run_row(db: &Connection, id: &str) -> Result<Option<RunRow>, Fail> {
    one(db, "SELECT * FROM scheduled_job_runs WHERE id = ?", [id], RunRow::read)
}
