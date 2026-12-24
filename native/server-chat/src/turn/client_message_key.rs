//! `lib/client-message-key.ts`: the key of a send, asked of the table.

use topics_server_core::rusqlite::{params, Connection, OptionalExtension};

/// The id of the row this session already stored under `key`.
pub fn row_stored_under_key(db: Option<&Connection>, session_key: &str, key: &str) -> Result<Option<String>, String> {
    let Some(db) = db else { return Ok(None) };
    db.query_row(
        "SELECT id FROM messages WHERE session_key = ?1 AND client_message_id = ?2 LIMIT 1",
        params![session_key, key],
        |r| r.get(0),
    )
    .optional()
    .map_err(|e| e.to_string())
}

/// The row that took `key` first, when `error` is SQLite refusing a second row
/// under it; `None` for any other error, which the caller passes on.
pub fn key_taken_by(error: &str, db: Option<&Connection>, session_key: &str, key: Option<&str>) -> Result<Option<String>, String> {
    match key {
        Some(key) if !key.is_empty() && error.contains("UNIQUE constraint failed: messages.session_key, messages.client_message_id") => {
            row_stored_under_key(db, session_key, key)
        }
        _ => Ok(None),
    }
}
