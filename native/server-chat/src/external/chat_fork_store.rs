//! `server/lib/chat-fork-store.ts`: `chat_forks`, one row per forked topic.

use std::collections::HashSet;

use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};

use super::chat_fork::ForkOrigin;

#[derive(Debug, Clone)]
pub struct ChatForkRow {
    pub session_key: String,
    pub parent_topic_id: String,
    pub parent_name: String,
    pub fork_point_message_id: String,
    pub runtime: String,
    pub parent_ref: Option<String>,
    pub parent_at: Option<String>,
    pub branch_ref: Option<String>,
    pub created_at: String,
    /// Where the branch starts when what came before did not fit the model (CHAT-FORK-07).
    pub history_from: Option<String>,
}

pub fn insert_chat_fork(db: &Connection, row: &ChatForkRow) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO chat_forks (session_key, parent_topic_id, parent_name, fork_point_message_id, runtime, parent_ref, parent_at, branch_ref, created_at, history_from)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![row.session_key, row.parent_topic_id, row.parent_name, row.fork_point_message_id, row.runtime, row.parent_ref, row.parent_at, row.branch_ref, row.created_at, row.history_from],
    )?;
    Ok(())
}

/// The fork a session was born from, or `None` for a chat that is not a branch.
pub fn read_fork_origin(db: &Connection, session_key: &str) -> rusqlite::Result<Option<ForkOrigin>> {
    db.query_row("SELECT runtime, parent_ref, parent_at, branch_ref FROM chat_forks WHERE session_key = ?", [session_key], |r| {
        Ok(ForkOrigin { runtime: r.get(0)?, parent_ref: r.get(1)?, parent_at: r.get(2)?, branch_ref: r.get(3)? })
    })
    .optional()
}

/// The fork consumed: the branch's memory is its own history from now on.
pub fn consume_fork(db: &Connection, session_key: &str) -> rusqlite::Result<()> {
    db.execute("UPDATE chat_forks SET parent_ref = NULL, parent_at = NULL WHERE session_key = ?", [session_key])?;
    Ok(())
}

/// The Claude Code sessions minted for a branch whose fork has not run yet.
pub fn pending_fork_sessions(db: &Connection) -> rusqlite::Result<HashSet<String>> {
    let mut query = db.prepare("SELECT branch_ref FROM chat_forks WHERE runtime = 'claude-cli' AND parent_ref IS NOT NULL AND branch_ref IS NOT NULL")?;
    let rows = query.query_map([], |r| r.get(0))?.collect();
    rows
}
