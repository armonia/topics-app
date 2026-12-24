//! `server/db/compaction-markers.ts`: the record that the CLI compacted the
//! context after a message. Errors reach the caller.

use rusqlite::types::Value;
use rusqlite::{params, Connection, OptionalExtension};

use crate::js;
use crate::{Env, Error, Result};

/// `StoredCompactionMarker`.
#[derive(Debug, Clone, PartialEq)]
pub struct Marker {
    pub id: String,
    pub topic_id: Option<String>,
    pub session_key: String,
    pub after_message_id: Option<String>,
    /// `auto`, `manual` or `unknown`.
    pub trigger: &'static str,
    pub pre_tokens: Option<f64>,
    pub post_tokens: Option<f64>,
    pub created_at: String,
}

#[derive(Debug, Clone, Default)]
pub struct NewMarker {
    pub session_key: String,
    pub topic_id: Option<String>,
    pub after_message_id: Option<String>,
    pub trigger: String,
    pub pre_tokens: Option<f64>,
    pub post_tokens: Option<f64>,
}

fn trigger(v: &str) -> &'static str {
    match v {
        "auto" => "auto",
        "manual" => "manual",
        _ => "unknown",
    }
}

pub fn insert_compaction_marker(
    db: &Connection,
    env: &dyn Env,
    input: &NewMarker,
) -> Result<Marker> {
    let row = Marker {
        id: env.new_id()?,
        topic_id: input.topic_id.clone(),
        session_key: input.session_key.clone(),
        after_message_id: input.after_message_id.clone(),
        trigger: trigger(&input.trigger),
        pre_tokens: input.pre_tokens,
        post_tokens: input.post_tokens,
        created_at: js::iso_from_millis(env.now_ms())
            .ok_or_else(|| Error::Other("Invalid Date".into()))?,
    };
    db.execute(
        "INSERT INTO compaction_markers
       (id, topic_id, session_key, after_message_id, trigger, pre_tokens, post_tokens, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            row.id,
            row.topic_id,
            row.session_key,
            row.after_message_id,
            row.trigger,
            row.pre_tokens,
            row.post_tokens,
            row.created_at,
        ],
    )?;
    Ok(row)
}

fn map_row(r: &rusqlite::Row) -> rusqlite::Result<Marker> {
    let value = |name: &str| r.get::<_, Value>(name);
    let optional = |v: Value| (v != Value::Null).then(|| js::to_string(&v));
    let number = |v: Value| match v {
        Value::Integer(i) => Some(i as f64),
        Value::Real(f) => Some(f),
        _ => None,
    };
    Ok(Marker {
        id: js::to_string(&value("id")?),
        topic_id: optional(value("topic_id")?),
        session_key: js::to_string(&value("session_key")?),
        after_message_id: optional(value("after_message_id")?),
        trigger: trigger(match &value("trigger")? {
            Value::Text(s) => s,
            _ => "",
        }),
        pre_tokens: number(value("pre_tokens")?),
        post_tokens: number(value("post_tokens")?),
        created_at: js::to_string(&value("created_at")?),
    })
}

fn by_id(db: &Connection, id: &str) -> Result<Option<Marker>> {
    let sql = "SELECT * FROM compaction_markers WHERE id = ?";
    Ok(db.query_row(sql, [id], map_row).optional()?)
}

/// Inserts, unless the session's latest marker already anchors to the same
/// message: then that one is kept and only gains the token counts it lacked.
pub fn insert_compaction_marker_if_new(
    db: &Connection,
    env: &dyn Env,
    input: &NewMarker,
) -> Result<Marker> {
    let latest = db
        .query_row(
            "SELECT * FROM compaction_markers WHERE session_key = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
            [&input.session_key],
            map_row,
        )
        .optional()?;
    let Some(latest) = latest.filter(|l| l.after_message_id == input.after_message_id) else {
        return insert_compaction_marker(db, env, input);
    };
    let pre = input.pre_tokens.filter(|_| latest.pre_tokens.is_none());
    let post = input.post_tokens.filter(|_| latest.post_tokens.is_none());
    let patch: Vec<(&str, f64)> = [("pre_tokens = ?", pre), ("post_tokens = ?", post)]
        .into_iter()
        .filter_map(|(set, v)| Some((set, v?)))
        .collect();
    if !patch.is_empty() {
        let sets: Vec<&str> = patch.iter().map(|p| p.0).collect();
        let mut args: Vec<Value> = patch.iter().map(|p| Value::Real(p.1)).collect();
        args.push(Value::Text(latest.id.clone()));
        db.execute(
            &format!(
                "UPDATE compaction_markers SET {} WHERE id = ?",
                sets.join(", ")
            ),
            rusqlite::params_from_iter(args),
        )?;
    }
    by_id(db, &latest.id)?.ok_or_else(|| Error::Other("the compaction marker is gone".into()))
}

/// All markers of a session, oldest first.
pub fn get_compaction_markers_by_session(
    db: &Connection,
    session_key: &str,
) -> Result<Vec<Marker>> {
    let mut statement = db.prepare(
        "SELECT * FROM compaction_markers WHERE session_key = ? ORDER BY created_at ASC, rowid ASC",
    )?;
    let rows = statement.query_map([session_key], map_row)?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// Fills the post-compaction count of the latest marker that lacks one. `None`
/// when there is nothing to fill or the count is implausible.
pub fn backfill_post_tokens(
    db: &Connection,
    env: &dyn Env,
    session_key: &str,
    post_tokens: f64,
) -> Result<Option<Marker>> {
    if !post_tokens.is_finite() || post_tokens < 0.0 {
        return Ok(None);
    }
    let target = db
        .query_row(
            "SELECT id, pre_tokens FROM compaction_markers
        WHERE session_key = ? AND post_tokens IS NULL
        ORDER BY created_at DESC, rowid DESC LIMIT 1",
            [session_key],
            |r| Ok((r.get::<_, Value>(0)?, r.get::<_, Value>(1)?)),
        )
        .optional()?;
    let Some((id, pre)) = target else {
        return Ok(None);
    };
    let id = match &id {
        Value::Null => return Ok(None),
        Value::Integer(0) => return Ok(None),
        Value::Text(s) if s.is_empty() => return Ok(None),
        v => js::to_string(v),
    };
    // A compaction shrinks the context: post >= pre is the wrong number.
    if matches!(pre, Value::Integer(_) | Value::Real(_)) && post_tokens >= js::to_number(&pre) {
        env.warn(&format!(
            "[compaction] rejected implausible post_tokens {} (pre {}) for {session_key}",
            js::number_to_string(post_tokens),
            js::to_string(&pre),
        ));
        return Ok(None);
    }
    db.execute(
        "UPDATE compaction_markers SET post_tokens = ? WHERE id = ?",
        params![post_tokens, id],
    )?;
    by_id(db, &id)
}
