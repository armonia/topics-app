//! `server/db/activity-log.ts`: the central writer of `activity_log`. Writes are
//! best-effort and never break the caller. Retention is checked per insert.

use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, Connection};

use crate::js::{self, Json};
use crate::{Env, Result};

/// Maximum rows kept; older rows are deleted on insert.
const MAX_ROWS: i64 = 10_000;

/// The two titles that say a PERSON stopped a turn (`server/lib/cancelled-notice.ts`).
pub const USER_ABORT_LOG_TITLE: &str = "stream aborted by user";
pub const STOP_PRESSED_LOG_TITLE: &str = "stop pressed by user";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Debug,
    Info,
    Warn,
    Error,
}

impl Level {
    pub fn as_str(self) -> &'static str {
        match self {
            Level::Debug => "debug",
            Level::Info => "info",
            Level::Warn => "warn",
            Level::Error => "error",
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct Entry {
    pub category: String,
    pub level: Option<Level>,
    pub title: String,
    pub detail: Option<String>,
    pub entity_type: Option<String>,
    pub entity_id: Option<String>,
    pub actor: Option<String>,
    pub session_key: Option<String>,
    pub metadata: Option<serde_json::Map<String, serde_json::Value>>,
}

fn insert(db: &Connection, env: &dyn Env, entry: &Entry, metadata: Option<String>) -> Result<()> {
    db.execute(
        "INSERT INTO activity_log
        (id, timestamp, category, level, title, detail, entity_type, entity_id, actor, session_key, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            env.new_id()?,
            js::iso_from_millis(env.now_ms()),
            entry.category,
            entry.level.unwrap_or(Level::Info).as_str(),
            entry.title,
            entry.detail,
            entry.entity_type,
            entry.entity_id,
            entry.actor,
            entry.session_key,
            metadata,
        ],
    )?;
    Ok(())
}

fn write(db: &Connection, env: &dyn Env, entry: &Entry, metadata: Option<String>) {
    match insert(db, env, entry, metadata) {
        Ok(()) => enforce_retention(db, env),
        Err(e) => env.warn(&format!("[activity-log] insert failed: {e}")),
    }
}

/// `logActivity`.
pub fn log_activity(db: &Connection, env: &dyn Env, entry: &Entry) {
    let metadata = entry
        .metadata
        .clone()
        .map(|m| Json::from_serde(&m.into()).stringify());
    write(db, env, entry, metadata);
}

fn enforce_retention(db: &Connection, env: &dyn Env) {
    let run = || -> Result<()> {
        let count: i64 =
            db.query_row("SELECT COUNT(*) AS c FROM activity_log", [], |r| r.get(0))?;
        if count > MAX_ROWS {
            db.execute(
                "DELETE FROM activity_log
       WHERE id IN (
         SELECT id FROM activity_log ORDER BY timestamp ASC LIMIT ?
       )",
                [count - MAX_ROWS],
            )?;
        }
        Ok(())
    };
    if let Err(e) = run() {
        env.warn(&format!("[activity-log] retention check failed: {e}"));
    }
}

/// `StreamLogContext`.
#[derive(Debug, Clone, Default)]
pub struct StreamContext {
    pub session_key: String,
    pub topic_id: Option<String>,
    pub duration_ms: Option<f64>,
    pub tool_call_count: Option<f64>,
    pub sub_agent_parent_count: Option<f64>,
    pub prompt_tokens: Option<f64>,
    pub completion_tokens: Option<f64>,
    pub cost_cents: Option<f64>,
    pub error_message: Option<String>,
    /// Free-form extension, spread over the numbers above.
    pub extra: serde_json::Map<String, serde_json::Value>,
}

fn stream(
    db: &Connection,
    env: &dyn Env,
    ctx: &StreamContext,
    level: Level,
    title: &str,
    detail: Option<String>,
    numbers: &[(&str, Option<f64>)],
) {
    // As an object spread: an absent number holds its place for `extra`, and
    // is not written if nothing fills it.
    let mut fields: Vec<(Vec<u16>, Option<Json>)> = numbers
        .iter()
        .map(|(k, v)| (js::utf16(k), v.map(Json::Number)))
        .collect();
    for (key, value) in &ctx.extra {
        let (key, value) = (js::utf16(key), Some(Json::from_serde(value)));
        match fields.iter_mut().find(|(k, _)| *k == key) {
            Some(slot) => slot.1 = value,
            None => fields.push((key, value)),
        }
    }
    let metadata = Json::Object(
        fields
            .into_iter()
            .filter_map(|(k, v)| Some((k, v?)))
            .collect(),
    );
    let entry = Entry {
        category: "stream".into(),
        level: Some(level),
        title: title.into(),
        detail,
        entity_type: Some("topic".into()),
        entity_id: ctx.topic_id.clone(),
        session_key: Some(ctx.session_key.clone()),
        ..Entry::default()
    };
    write(db, env, &entry, Some(metadata.stringify()));
}

/// The provider went quiet for longer than the stream timeout.
pub fn log_stream_soft_timeout(db: &Connection, env: &dyn Env, ctx: &StreamContext) {
    let numbers = [
        ("durationMs", ctx.duration_ms),
        ("toolCallCount", ctx.tool_call_count),
        ("subAgentParentCount", ctx.sub_agent_parent_count),
    ];
    stream(
        db,
        env,
        ctx,
        Level::Warn,
        "stream soft timeout",
        None,
        &numbers,
    );
}

/// The absolute upper bound was reached.
pub fn log_stream_hard_timeout(db: &Connection, env: &dyn Env, ctx: &StreamContext) {
    let numbers = [
        ("durationMs", ctx.duration_ms),
        ("toolCallCount", ctx.tool_call_count),
        ("subAgentParentCount", ctx.sub_agent_parent_count),
    ];
    let title = "stream hard timeout (30 min)";
    stream(db, env, ctx, Level::Error, title, None, &numbers);
}

/// Provider error during streaming.
pub fn log_stream_error(db: &Connection, env: &dyn Env, ctx: &StreamContext) {
    let numbers = [
        ("durationMs", ctx.duration_ms),
        ("toolCallCount", ctx.tool_call_count),
    ];
    let detail = ctx.error_message.clone();
    stream(
        db,
        env,
        ctx,
        Level::Error,
        "stream provider error",
        detail,
        &numbers,
    );
}

/// Successful completion.
pub fn log_stream_complete(db: &Connection, env: &dyn Env, ctx: &StreamContext) {
    let numbers = [
        ("durationMs", ctx.duration_ms),
        ("promptTokens", ctx.prompt_tokens),
        ("completionTokens", ctx.completion_tokens),
        ("costCents", ctx.cost_cents),
    ];
    stream(
        db,
        env,
        ctx,
        Level::Info,
        "stream completed",
        None,
        &numbers,
    );
}

/// A cancelled turn. Without a title it reads as the person's abort.
pub fn log_stream_aborted(
    db: &Connection,
    env: &dyn Env,
    ctx: &StreamContext,
    title: Option<&str>,
) {
    let numbers = [
        ("durationMs", ctx.duration_ms),
        ("toolCallCount", ctx.tool_call_count),
    ];
    let title = title.unwrap_or(USER_ABORT_LOG_TITLE);
    stream(db, env, ctx, Level::Info, title, None, &numbers);
}

/// A provider recovered after a soft timeout.
pub fn log_stream_recovered(db: &Connection, env: &dyn Env, ctx: &StreamContext) {
    let numbers = [("durationMs", ctx.duration_ms)];
    let title = "stream recovered after soft timeout";
    stream(db, env, ctx, Level::Info, title, None, &numbers);
}

fn stop(session_key: &str, topic_id: Option<&str>, title: String) -> Entry {
    Entry {
        category: "stream".into(),
        level: Some(Level::Info),
        title,
        entity_type: Some("topic".into()),
        entity_id: topic_id.map(Into::into),
        session_key: Some(session_key.into()),
        ..Entry::default()
    }
}

/// The person pressed Stop on a live turn.
pub fn log_stop_pressed(db: &Connection, env: &dyn Env, session_key: &str, topic_id: Option<&str>) {
    let entry = stop(session_key, topic_id, STOP_PRESSED_LOG_TITLE.into());
    write(db, env, &entry, None);
}

/// The machine stopped a live turn on purpose.
pub fn log_machine_stop(
    db: &Connection,
    env: &dyn Env,
    session_key: &str,
    topic_id: Option<&str>,
    cause: &str,
    message_id: &str,
) {
    let metadata = Json::Object(vec![
        (js::utf16("cause"), Json::String(js::utf16(cause))),
        (js::utf16("messageId"), Json::String(js::utf16(message_id))),
    ]);
    let entry = stop(session_key, topic_id, format!("machine stop ({cause})"));
    write(db, env, &entry, Some(metadata.stringify()));
}

#[derive(Debug, Clone, Default)]
pub struct ListOptions {
    pub level: Option<Level>,
    pub category: Option<String>,
    pub session_key: Option<String>,
    pub since: Option<String>,
    pub limit: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Row {
    /// The columns of `activity_log` by name, as `SELECT *` returns them.
    pub columns: Vec<(String, Value)>,
}

/// Newest first. An error is a warning and an empty list.
pub fn list_activity(db: &Connection, env: &dyn Env, opts: &ListOptions) -> Vec<Row> {
    let run = || -> Result<Vec<Row>> {
        let mut conditions = Vec::new();
        let mut args: Vec<Value> = Vec::new();
        let filters = [
            ("level = ?", opts.level.map(Level::as_str)),
            ("category = ?", opts.category.as_deref()),
            ("session_key = ?", opts.session_key.as_deref()),
            ("timestamp >= ?", opts.since.as_deref()),
        ];
        for (condition, value) in filters {
            if let Some(value) = value.filter(|v| !v.is_empty()) {
                conditions.push(condition);
                args.push(Value::Text(value.into()));
            }
        }
        let filter = if conditions.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", conditions.join(" AND "))
        };
        let limit = opts.limit.unwrap_or(200.0);
        // `Math.min(Math.max(x, 1), 1000)` keeps NaN, which SQLite then refuses.
        args.push(Value::Real(if limit.is_nan() {
            limit
        } else {
            limit.clamp(1.0, 1000.0)
        }));
        let sql = format!("SELECT * FROM activity_log {filter} ORDER BY timestamp DESC LIMIT ?");
        let mut statement = db.prepare(&sql)?;
        let names: Vec<String> = statement
            .column_names()
            .iter()
            .map(|n| n.to_string())
            .collect();
        let rows = statement.query_map(params_from_iter(args), |r| {
            let columns = names
                .iter()
                .enumerate()
                .map(|(i, n)| Ok((n.clone(), r.get(i)?)))
                .collect::<rusqlite::Result<_>>()?;
            Ok(Row { columns })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    };
    run().unwrap_or_else(|e| {
        env.warn(&format!("[activity-log] list failed: {e}"));
        Vec::new()
    })
}
