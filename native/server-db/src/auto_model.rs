//! «Automatic» in the native engine picks a model (MSEL-15): the twin of
//! `server/lib/auto-model.ts`, which holds the rule and its reasons.

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use crate::{decode_col, Result};

pub const EVERYDAY_FAMILY: &str = "sonnet";
pub const CAPABLE_FAMILY: &str = "opus";

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Thresholds {
    /// At least this many sub-agents in the turn before.
    pub sub_agents: f64,
    /// At least this many tool calls in the turn before.
    pub tool_calls: f64,
    /// More than this many prompt tokens in the last model call.
    pub context_tokens: f64,
}

pub const DEFAULTS: Thresholds = Thresholds { sub_agents: 1.0, tool_calls: 15.0, context_tokens: 60_000.0 };

/// The `autoModel` key of `agent-engine.json`; a missing or broken value keeps the default.
pub fn parse_thresholds(raw: &Value) -> Thresholds {
    let read = |key: &str, fallback: f64| raw["autoModel"][key].as_f64().filter(|n| n.is_finite() && *n >= 1.0).map_or(fallback, f64::floor);
    Thresholds {
        sub_agents: read("subAgents", DEFAULTS.sub_agents),
        tool_calls: read("toolCalls", DEFAULTS.tool_calls),
        context_tokens: read("contextTokens", DEFAULTS.context_tokens),
    }
}

/// The answer rows of the turn before: those after the last message written before the last answer.
const PREVIOUS_TURN: &str = "
  SELECT blocks, tool_calls FROM messages
   WHERE session_key = ?1 AND role = 'assistant' AND COALESCE(partial, 0) = 0
     AND sort_order > COALESCE((
       SELECT MAX(sort_order) FROM messages
        WHERE session_key = ?1 AND role = 'user' AND sort_order < (
          SELECT MAX(sort_order) FROM messages WHERE session_key = ?1 AND role = 'assistant' AND COALESCE(partial, 0) = 0)
     ), -1)";

fn list(column: rusqlite::types::Value) -> Vec<Value> {
    let text = decode_col(&column).ok().flatten().unwrap_or_default();
    serde_json::from_str::<Vec<Value>>(&text).unwrap_or_default()
}

fn tool_names(blocks: rusqlite::types::Value, tool_calls: rusqlite::types::Value) -> Vec<String> {
    let name = |call: &Value| call["name"].as_str().unwrap_or_default().to_string();
    // A row with a timeline keeps its tool calls only there.
    let in_blocks: Vec<String> = list(blocks).iter().filter(|b| b["kind"] == "tool").map(|b| name(&b["toolCall"])).collect();
    if in_blocks.is_empty() {
        list(tool_calls).iter().map(name).collect()
    } else {
        in_blocks
    }
}

fn outgrows(db: &Connection, session_key: &str, limits: Thresholds) -> Result<bool> {
    let mut statement = db.prepare(PREVIOUS_TURN)?;
    let rows = statement.query_map([session_key], |row| Ok(tool_names(row.get(0)?, row.get(1)?)))?;
    let names: Vec<String> = rows.collect::<rusqlite::Result<Vec<_>>>()?.concat();
    let sub_agents = names.iter().filter(|n| *n == "spawn_agent" || n.ends_with("__spawn_agent")).count();
    let measured: Option<Option<f64>> = db.query_row("SELECT last_prompt_tokens FROM topics WHERE session_key = ?", [session_key], |r| r.get(0)).optional()?;
    let context_tokens = measured.flatten().unwrap_or(0.0);
    Ok(sub_agents as f64 >= limits.sub_agents || names.len() as f64 >= limits.tool_calls || context_tokens > limits.context_tokens)
}

/// The model the chat had moved up to, if it ever did.
pub fn kept_model(db: &Connection, topic_id: &str) -> Result<Option<String>> {
    let kept: Option<Option<String>> = db.query_row("SELECT auto_model FROM topics WHERE id = ?", [topic_id], |r| r.get(0)).optional()?;
    Ok(kept.flatten().filter(|m| !m.is_empty()))
}

/// Stores, or with `None` forgets, the model the chat moved up to.
pub fn keep_model(db: &Connection, topic_id: &str, model: Option<&str>) -> Result<()> {
    db.execute("UPDATE topics SET auto_model = ? WHERE id = ?", params![model, topic_id])?;
    Ok(())
}

/// The model a turn of an Automatic chat starts on; `true` = this call moved the
/// chat up. `may_climb` is false for a turn that does not start here.
pub fn automatic_model(
    db: &Connection,
    (topic_id, session_key): (&str, &str),
    may_climb: bool,
    limits: Thresholds,
    newest: impl Fn(&str) -> String,
) -> Result<(String, bool)> {
    if let Some(kept) = kept_model(db, topic_id)? {
        return Ok((kept, false));
    }
    if may_climb && outgrows(db, session_key, limits)? {
        let model = newest(CAPABLE_FAMILY);
        keep_model(db, topic_id, Some(&model))?;
        return Ok((model, true));
    }
    Ok((newest(EVERYDAY_FAMILY), false))
}

/// The prompt size of the latest model call of a chat served by the Topics engine.
pub fn record_prompt_size(db: &Connection, topic_id: &str, tokens: f64) -> Result<()> {
    if tokens > 0.0 {
        db.execute("UPDATE topics SET last_prompt_tokens = ? WHERE id = ?", params![tokens.round() as i64, topic_id])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    //! The same cases as `server/lib/auto-model.test.ts`.
    use super::*;

    fn seed() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT, auto_model TEXT, last_prompt_tokens INTEGER);
             CREATE TABLE messages (session_key TEXT, role TEXT, blocks TEXT, tool_calls TEXT, partial INTEGER, sort_order INTEGER);
             INSERT INTO topics (id, session_key) VALUES ('t', 's');",
        )
        .unwrap();
        db
    }

    fn row(db: &Connection, order: i64, role: &str, tools: &[&str], partial: i64) {
        let blocks: Vec<Value> = tools.iter().map(|name| serde_json::json!({ "kind": "tool", "toolCall": { "name": name } })).collect();
        db.execute("INSERT INTO messages VALUES ('s', ?, ?, '[]', ?, ?)", params![role, Value::from(blocks).to_string(), partial, order]).unwrap();
    }

    fn pick(db: &Connection, may_climb: bool) -> (String, bool) {
        automatic_model(db, ("t", "s"), may_climb, DEFAULTS, |family| format!("newest-{family}")).unwrap()
    }

    #[test]
    fn climbs_once_at_a_start_of_turn_and_stays() {
        let db = seed();
        assert_eq!(pick(&db, true), ("newest-sonnet".into(), false));
        record_prompt_size(&db, "t", 70_000.0).unwrap();
        assert_eq!(pick(&db, false), ("newest-sonnet".into(), false));
        assert_eq!(pick(&db, true), ("newest-opus".into(), true));
        record_prompt_size(&db, "t", 10.0).unwrap();
        assert_eq!(pick(&db, true), ("newest-opus".into(), false));
        keep_model(&db, "t", None).unwrap();
        assert_eq!(pick(&db, true), ("newest-sonnet".into(), false));
    }

    #[test]
    fn counts_the_turn_before_only() {
        let db = seed();
        let many = ["bash"; 20];
        row(&db, 1, "user", &[], 0);
        row(&db, 2, "assistant", &many, 0);
        row(&db, 3, "user", &[], 0);
        row(&db, 4, "assistant", &["bash"], 0);
        row(&db, 5, "user", &[], 0);
        row(&db, 6, "assistant", &many, 1);
        assert_eq!(pick(&db, true).1, false);
        row(&db, 7, "user", &[], 0);
        row(&db, 8, "assistant", &["mcp__topics__spawn_agent"], 0);
        assert_eq!(pick(&db, true), ("newest-opus".into(), true));
    }

    #[test]
    fn reads_each_threshold_on_its_own() {
        let raw = serde_json::json!({ "autoModel": { "toolCalls": 3.9, "contextTokens": -1, "subAgents": "2" } });
        assert_eq!(parse_thresholds(&raw), Thresholds { tool_calls: 3.0, ..DEFAULTS });
        assert_eq!(parse_thresholds(&Value::Null), DEFAULTS);
    }
}
