//! The proof that the wake of a chat wait arrived: the row it left in the chat.
//! Read by the slices that keep waits, which do not depend on each other.

use crate::rusqlite::{self, Connection, OptionalExtension};

/// Is the wake of this wait already a row of the chat, alone or with others?
pub fn wake_stored(db: &Connection, session_key: &str, wait_id: &str) -> rusqlite::Result<bool> {
    let sql = "SELECT 1 FROM messages WHERE session_key = ?1 AND client_message_id >= 'mail-wait:' AND client_message_id < 'mail-wait;'
                 AND instr(',' || substr(client_message_id, 11) || ',', ',' || ?2 || ',') > 0 LIMIT 1";
    Ok(db.query_row(sql, [session_key, wait_id], |_| Ok(())).optional()?.is_some())
}
