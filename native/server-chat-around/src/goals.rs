//! The goal of a chat (`server/services/goals.ts`): one active row per topic,
//! its plan rewritten as a whole. Writes `topic_goals` and `topic_goal_steps`,
//! which no other module of Bun writes.

use std::collections::HashMap;

use serde_json::{json, Map, Value};
use topics_server_core::js::{iso_time, stringify};
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::rusqlite::{params_from_iter, Connection, OptionalExtension, Row};

/// Message of the error Bun throws for an empty goal.
pub const CONTENT_REQUIRED: &str = "goal_content_required";

#[derive(Debug)]
pub enum GoalError {
    ContentRequired,
    Sqlite(topics_server_core::rusqlite::Error),
}

impl std::fmt::Display for GoalError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            GoalError::ContentRequired => f.write_str(CONTENT_REQUIRED),
            GoalError::Sqlite(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for GoalError {}

impl From<topics_server_core::rusqlite::Error> for GoalError {
    fn from(e: topics_server_core::rusqlite::Error) -> Self {
        GoalError::Sqlite(e)
    }
}

/// `String.prototype.trim`: Unicode white space and line ends, the byte order mark
/// included and U+0085 excluded.
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// A column as `String(value)` writes it.
fn text(value: &Sql) -> String {
    match value {
        Sql::Null => "null".into(),
        Sql::Integer(n) => n.to_string(),
        Sql::Real(n) => topics_server_core::js::number(*n),
        Sql::Text(s) => s.clone(),
        Sql::Blob(b) => b.iter().map(u8::to_string).collect::<Vec<_>>().join(","),
    }
}

/// `Number(value) || 0`.
fn number(value: &Sql) -> Value {
    let n = match value {
        Sql::Integer(n) => return json!(n),
        Sql::Real(n) => *n,
        Sql::Text(s) => js_trim(s).parse().unwrap_or(0.0),
        _ => 0.0,
    };
    if n.fract() == 0.0 && n.abs() < 9e15 {
        json!(n as i64)
    } else if n.is_finite() {
        json!(n)
    } else {
        json!(0)
    }
}

fn column(row: &Row<'_>, name: &str) -> Sql {
    row.get::<_, Sql>(name).unwrap_or(Sql::Null)
}

fn one_of<'a>(value: &str, allowed: &[&'a str], fallback: &'a str) -> &'a str {
    allowed.iter().copied().find(|a| *a == value).unwrap_or(fallback)
}

fn step_status(value: &str) -> &'static str {
    one_of(value, &["pending", "in_progress", "completed"], "pending")
}

fn loop_state(value: &str) -> &'static str {
    one_of(value, &["running", "blocked", "stopped"], "running")
}

fn sql_text(value: &Sql) -> &str {
    match value {
        Sql::Text(s) => s,
        _ => "",
    }
}

fn steps_for(db: &Connection, goal_ids: &[String]) -> Result<HashMap<String, Vec<Value>>, GoalError> {
    let mut out: HashMap<String, Vec<Value>> = HashMap::new();
    if goal_ids.is_empty() {
        return Ok(out);
    }
    let marks = vec!["?"; goal_ids.len()].join(",");
    let mut statement = db.prepare(&format!("SELECT * FROM topic_goal_steps WHERE goal_id IN ({marks}) ORDER BY goal_id, position ASC"))?;
    let mut rows = statement.query(params_from_iter(goal_ids))?;
    while let Some(r) = rows.next()? {
        let goal_id = text(&column(r, "goal_id"));
        let step = json!({
            "id": text(&column(r, "id")),
            "goalId": goal_id,
            "position": number(&column(r, "position")),
            "content": text(&column(r, "content")),
            "status": step_status(sql_text(&column(r, "status"))),
            "updatedAt": text(&column(r, "updated_at")),
        });
        out.entry(goal_id).or_default().push(step);
    }
    Ok(out)
}

fn map_goal(r: &Row<'_>) -> Value {
    let closed = column(r, "closed_at");
    json!({
        "id": text(&column(r, "id")),
        "topicId": text(&column(r, "topic_id")),
        "content": text(&column(r, "content")),
        "status": one_of(sql_text(&column(r, "status")), &["achieved", "abandoned"], "active"),
        "createdBy": if sql_text(&column(r, "created_by")) == "agent" { "agent" } else { "human" },
        "createdAt": text(&column(r, "created_at")),
        "closedAt": if closed == Sql::Null { Value::Null } else { Value::String(text(&closed)) },
        "steps": [],
        "continuations": number(&column(r, "continuations")),
        "idleTurns": number(&column(r, "idle_turns")),
        "loopState": loop_state(sql_text(&column(r, "loop_state"))),
    })
}

fn id_of(goal: &Value) -> String {
    goal["id"].as_str().unwrap_or_default().to_owned()
}

fn with_steps(db: &Connection, mut goals: Vec<Value>) -> Result<Vec<Value>, GoalError> {
    let ids: Vec<String> = goals.iter().map(id_of).collect();
    let mut steps = steps_for(db, &ids)?;
    for goal in &mut goals {
        goal["steps"] = Value::Array(steps.remove(&id_of(goal)).unwrap_or_default());
    }
    Ok(goals)
}

fn one(db: &Connection, sql: &str, key: &str) -> Result<Option<Value>, GoalError> {
    let row = db.query_row(sql, [key], |r| Ok(map_goal(r))).optional()?;
    Ok(match row {
        Some(goal) => with_steps(db, vec![goal])?.pop(),
        None => None,
    })
}

/// The goal the topic is chasing now.
pub fn get_active_goal(db: &Connection, topic_id: &str) -> Result<Option<Value>, GoalError> {
    one(db, "SELECT * FROM topic_goals WHERE topic_id = ? AND status = 'active'", topic_id)
}

/// The whole history of the topic, newest first.
pub fn list_goals(db: &Connection, topic_id: &str) -> Result<Vec<Value>, GoalError> {
    let mut statement = db.prepare("SELECT * FROM topic_goals WHERE topic_id = ? ORDER BY created_at DESC, rowid DESC")?;
    let goals = statement.query_map([topic_id], |r| Ok(map_goal(r)))?.collect::<Result<Vec<_>, _>>()?;
    with_steps(db, goals)
}

pub fn get_goal(db: &Connection, goal_id: &str) -> Result<Option<Value>, GoalError> {
    one(db, "SELECT * FROM topic_goals WHERE id = ?", goal_id)
}

/// Runs `change` in a transaction, or inside the one already open.
fn transaction(db: &Connection, change: impl FnOnce(&Connection) -> Result<(), GoalError>) -> Result<(), GoalError> {
    let tx = db.unchecked_transaction()?;
    change(&tx)?;
    Ok(tx.commit()?)
}

const ABANDON: &str = "UPDATE topic_goals SET status = 'abandoned', closed_at = ?\n        WHERE topic_id = ? AND status = 'active'";

/// Declares the topic's goal; an active one is abandoned in the same transaction.
/// `created_by` is `human` when absent.
pub fn set_goal(db: &Connection, topic_id: &str, content: &str, created_by: Option<&str>, now_ms: i64) -> Result<Value, GoalError> {
    let content = js_trim(content);
    if content.is_empty() {
        return Err(GoalError::ContentRequired);
    }
    let id = uuid::Uuid::new_v4().to_string();
    let now = iso_time(now_ms);
    transaction(db, |tx| {
        tx.execute(ABANDON, [now.as_str(), topic_id])?;
        tx.execute(
            "INSERT INTO topic_goals (id, topic_id, content, status, created_by, created_at, closed_at)\n       VALUES (?, ?, ?, 'active', ?, ?, NULL)",
            [id.as_str(), topic_id, content, created_by.unwrap_or("human"), now.as_str()],
        )?;
        Ok(())
    })?;
    Ok(get_goal(db, &id)?.unwrap_or(Value::Null))
}

/// Closes a goal as `achieved` or `abandoned`; a closed one stays as it is.
pub fn close_goal(db: &Connection, goal_id: &str, status: &str, now_ms: i64) -> Result<Option<Value>, GoalError> {
    let Some(existing) = get_goal(db, goal_id)? else { return Ok(None) };
    if existing["status"] != "active" {
        return Ok(Some(existing));
    }
    db.execute("UPDATE topic_goals SET status = ?, closed_at = ? WHERE id = ?", [status, iso_time(now_ms).as_str(), goal_id])?;
    get_goal(db, goal_id)
}

#[derive(Debug, Clone, Default)]
pub struct LoopUpdate {
    pub continuations: Option<i64>,
    pub idle_turns: Option<i64>,
    pub state: Option<String>,
}

/// The only writer of the three loop columns; a closed goal is not touched.
pub fn set_goal_loop(db: &Connection, goal_id: &str, update: &LoopUpdate) -> Result<Option<Value>, GoalError> {
    let Some(existing) = get_goal(db, goal_id)? else { return Ok(None) };
    if existing["status"] != "active" {
        return Ok(Some(existing));
    }
    let continuations = update.continuations.or_else(|| existing["continuations"].as_i64()).unwrap_or(0);
    let idle_turns = update.idle_turns.or_else(|| existing["idleTurns"].as_i64()).unwrap_or(0);
    let state = loop_state(update.state.as_deref().or_else(|| existing["loopState"].as_str()).unwrap_or_default());
    db.execute(
        "UPDATE topic_goals SET continuations = ?, idle_turns = ?, loop_state = ? WHERE id = ?",
        topics_server_core::rusqlite::params![continuations, idle_turns, state, goal_id],
    )?;
    get_goal(db, goal_id)
}

/// The person adopts a goal the agent proposed.
pub fn promote_goal(db: &Connection, goal_id: &str) -> Result<Option<Value>, GoalError> {
    let Some(existing) = get_goal(db, goal_id)? else { return Ok(None) };
    if existing["createdBy"] == "human" {
        return Ok(Some(existing));
    }
    db.execute("UPDATE topic_goals SET created_by = 'human' WHERE id = ?", [goal_id])?;
    get_goal(db, goal_id)
}

/// Reopens a closed goal, abandoning the active one; its loop starts from zero.
pub fn reopen_goal(db: &Connection, goal_id: &str, now_ms: i64) -> Result<Option<Value>, GoalError> {
    let Some(existing) = get_goal(db, goal_id)? else { return Ok(None) };
    if existing["status"] == "active" {
        return Ok(Some(existing));
    }
    let topic_id = existing["topicId"].as_str().unwrap_or_default().to_owned();
    transaction(db, |tx| {
        tx.execute(ABANDON, [iso_time(now_ms).as_str(), topic_id.as_str()])?;
        tx.execute(
            "UPDATE topic_goals\n          SET status = 'active', closed_at = NULL,\n              continuations = 0, idle_turns = 0, loop_state = 'running'\n        WHERE id = ?",
            [goal_id],
        )?;
        Ok(())
    })?;
    get_goal(db, goal_id)
}

/// `String(value ?? "")`.
fn coalesced(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Object(_)) => "[object Object]".into(),
        Some(Value::Array(items)) => items.iter().map(|i| coalesced(Some(i))).collect::<Vec<_>>().join(","),
        Some(other) => stringify(other),
    }
}

/// Replaces the plan in one transaction; empty lines are dropped.
pub fn replace_steps(db: &Connection, goal_id: &str, steps: &[Value], now_ms: i64) -> Result<Vec<Value>, GoalError> {
    let empty = Map::new();
    let clean: Vec<(String, &str)> = steps
        .iter()
        .map(|s| {
            let s = s.as_object().unwrap_or(&empty);
            let status = step_status(s.get("status").and_then(Value::as_str).unwrap_or_default());
            (js_trim(&coalesced(s.get("content"))).to_owned(), status)
        })
        .filter(|(content, _)| !content.is_empty())
        .collect();
    let now = iso_time(now_ms);
    transaction(db, |tx| {
        tx.execute("DELETE FROM topic_goal_steps WHERE goal_id = ?", [goal_id])?;
        let mut insert = tx.prepare(
            "INSERT INTO topic_goal_steps (id, goal_id, position, content, status, updated_at)\n       VALUES (?, ?, ?, ?, ?, ?)",
        )?;
        for (i, (content, status)) in clean.iter().enumerate() {
            insert.execute(topics_server_core::rusqlite::params![uuid::Uuid::new_v4().to_string(), goal_id, i as i64, content, status, now])?;
        }
        Ok(())
    })?;
    Ok(steps_for(db, &[goal_id.to_owned()])?.remove(goal_id).unwrap_or_default())
}

/// The block the envelope injects; `None` without an active goal.
pub fn goal_context_content(goal: Option<&Value>) -> Option<String> {
    let goal = goal.filter(|g| g["status"] == "active")?;
    let mut lines = vec![format!("Obiettivo di questa conversazione: {}", goal["content"].as_str().unwrap_or_default())];
    let steps = goal["steps"].as_array().map(Vec::as_slice).unwrap_or_default();
    if !steps.is_empty() {
        lines.push(String::new());
        lines.push("Piano dichiarato:".into());
        for s in steps {
            let mark = match s["status"].as_str() {
                Some("completed") => "x",
                Some("in_progress") => "~",
                _ => " ",
            };
            lines.push(format!("  [{mark}] {}", s["content"].as_str().unwrap_or_default()));
        }
    }
    lines.push(String::new());
    lines.push("Resta su questo obiettivo. Se l'utente lo cambia, dillo esplicitamente invece di seguirlo in silenzio.".into());
    lines.push("Tieni i passi aggiornati con update_goal_steps a ogni passo che finisci: è ciò che l'utente vede sopra la chat.".into());
    Some(lines.join("\n"))
}

/// What the envelope says when there is no active goal.
pub fn goal_tools_hint_content() -> &'static str {
    "Per un lavoro a più passi dichiara l'obiettivo con set_goal e tieni i passi aggiornati con update_goal_steps: è ciò che l'utente vede sopra la chat. A fine lavoro dichiara con declare_close_state se la chat si può chiudere o cosa aspetta."
}
