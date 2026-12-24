//! The public surface of the crate, one line of intent per entry. The wiring
//! reads this file; the bodies live in the modules it re-exports.
//!
//! Rows and wire objects that Bun passes around as JSON stay `serde_json::Value`
//! so that key order and unknown keys survive. Time is a parameter (`now_ms`),
//! and everything owned by another part of the server is a trait of `ports`.
//!
//! First publication: signatures only. The bodies land module by module and
//! this file turns into re-exports of them.

use std::collections::HashMap;

use serde_json::Value;
use topics_server_core::rusqlite::Connection;

// --- Questions to the person -------------------------------------------------

/// An answer the model has not received yet (`answer-relay.ts`).
#[derive(Debug, Clone, PartialEq)]
pub struct OwedAnswer {
    pub session_key: String,
    pub tool_call_id: String,
    pub row_id: Option<String>,
    pub content: String,
}

/// The owed answer of a stored question call, if it carries one.
pub fn owed_answer_of(_call: &Value, _session_key: Option<&str>, _row_id: &str) -> Option<OwedAnswer> { todo!() }
/// The id of the row that carries the open ask `tool_call_id`.
pub fn row_carrying_ask(_rows: &[Value], _tool_call_id: &str) -> Option<String> { todo!() }
/// When the question a row still waits on was asked (`waiting-ask.ts`).
pub fn waiting_ask_started_at(_tool_calls_json: Option<&str>, _blocks_json: Option<&str>, _fallback_now_ms: i64, _live_only: bool) -> Option<i64> { todo!() }

// --- Goals and plans ---------------------------------------------------------

pub fn get_active_goal(_db: &Connection, _topic_id: &str) -> Result<Option<Value>, ApiError> { todo!() }
pub fn list_goals(_db: &Connection, _topic_id: &str) -> Result<Vec<Value>, ApiError> { todo!() }
pub fn set_goal(_db: &Connection, _topic_id: &str, _content: &str, _created_by: &str, _now_ms: i64) -> Result<Value, ApiError> { todo!() }
pub fn close_goal(_db: &Connection, _goal_id: &str, _status: &str, _now_ms: i64) -> Result<Option<Value>, ApiError> { todo!() }
pub fn promote_goal(_db: &Connection, _goal_id: &str, _now_ms: i64) -> Result<Option<Value>, ApiError> { todo!() }
pub fn reopen_goal(_db: &Connection, _goal_id: &str, _now_ms: i64) -> Result<Option<Value>, ApiError> { todo!() }
pub fn replace_steps(_db: &Connection, _goal_id: &str, _steps: &[Value], _now_ms: i64) -> Result<Vec<Value>, ApiError> { todo!() }
pub fn goal_context_content(_goal: Option<&Value>) -> Option<String> { todo!() }

// --- Tool results ------------------------------------------------------------

/// Text of a failed tool call (`tool-finalize-status.ts`).
pub fn failed_tool_text(_result: &str, _tool_name: Option<&str>) -> String { todo!() }
/// Blocks without the outputs that move to `message_tool_outputs`, and those outputs by call id.
pub fn split_tool_outputs(_blocks: &[Value]) -> Option<(Vec<Value>, HashMap<String, Value>)> { todo!() }
/// Puts stored outputs back into blocks; the ids that were restored.
pub fn restore_tool_outputs(_blocks: &mut [Value], _stored: &HashMap<String, Value>) -> Vec<String> { todo!() }
/// Does a remembered grant answer this tool call without asking?
pub fn decide_grant(_tool_name: &str, _patterns: &[String]) -> &'static str { todo!() }

// --- Commands ----------------------------------------------------------------

/// The entries of the slash command menu.
pub fn slash_menu_entries(_provider: Option<&str>, _session_key: Option<&str>, _project_path: Option<&str>, _cwd: &str, _home: &str) -> Vec<Value> { todo!() }
/// What `/clear` does on this provider: `reset`, `in-band` or `none`.
pub fn clear_action_for(_can_reset: bool, _can_send: bool) -> &'static str { todo!() }

// --- Closing notices ---------------------------------------------------------

pub fn crashed_turn_notice(_row: Option<&Value>, _error: &str) -> Option<String> { todo!() }
pub fn send_failure_notice(_row: Option<&Value>, _error: &str) -> Option<String> { todo!() }

// --- Errors ------------------------------------------------------------------

/// What a function of this crate refuses, with the message Bun throws.
#[derive(Debug, Clone, PartialEq)]
pub struct ApiError(pub String);

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ApiError {}
