//! `server/lib/chat-tools.ts`: the tools a chat is limited to for its whole life.

use std::collections::HashSet;

use serde_json::Value;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};

use super::util::js_trim;

/// The only engine that holds a chat to its list.
pub const LIMITED_CHAT_PROVIDER: &str = "topics";

pub fn insert_chat_tools(db: &Connection, session_key: &str, tools: &[String], created_at: &str) -> rusqlite::Result<()> {
    let list = topics_server_core::js::stringify(&tools.into());
    db.execute("INSERT INTO chat_tool_limits (session_key, tools, created_at) VALUES (?, ?, ?)", params![session_key, list, created_at])?;
    Ok(())
}

/// A database without the table never had a list written; any other failure is
/// an error, so the caller refuses instead of giving every tool.
fn or_if_never_written<T>(never: T, read: rusqlite::Result<T>) -> rusqlite::Result<T> {
    match read {
        Err(error) if error.to_string().contains("no such table: chat_tool_limits") || error.to_string().contains("no such table: main.chat_tool_limits") => Ok(never),
        other => other,
    }
}

/// The tools this chat may use, `None` for no limit. A list that cannot be
/// parsed allows nothing.
pub fn read_chat_tools(db: Option<&Connection>, session_key: &str) -> rusqlite::Result<Option<Vec<String>>> {
    let Some(db) = db else { return Ok(None) };
    let row = db
        .query_row("SELECT tools FROM chat_tool_limits WHERE session_key = ?", [session_key], |r| r.get::<_, String>(0))
        .optional();
    Ok(or_if_never_written(None, row)?.map(|text| {
        serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| v.as_array().map(|a| a.iter().filter_map(|t| t.as_str().map(str::to_string)).collect()))
            .unwrap_or_default()
    }))
}

/// Is this chat limited? For who only has to leave something out of it: a list
/// that cannot be read counts as one, so the doubt never adds anything.
pub fn is_limited_chat(db: &Connection, session_key: &str) -> bool {
    !matches!(read_chat_tools(Some(db), session_key), Ok(None))
}

/// The chats that have a list.
pub fn limited_chat_keys(db: Option<&Connection>) -> rusqlite::Result<HashSet<String>> {
    let Some(db) = db else { return Ok(HashSet::new()) };
    let keys = db
        .prepare("SELECT session_key FROM chat_tool_limits")
        .and_then(|mut q| q.query_map([], |r| r.get(0))?.collect());
    or_if_never_written(HashSet::new(), keys)
}

/// `tools` of a request: `Ok(None)` when absent, `Err` when it is not a list of names.
pub fn requested_chat_tools(raw: Option<&Value>) -> Result<Option<Vec<String>>, ()> {
    match raw {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(items)) => items
            .iter()
            .map(|t| t.as_str().filter(|s| !js_trim(s).is_empty()).map(str::to_string).ok_or(()))
            .collect::<Result<Vec<_>, ()>>()
            .map(Some),
        Some(_) => Err(()),
    }
}
