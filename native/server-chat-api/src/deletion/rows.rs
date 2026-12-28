//! The database side of a deletion: what is read of a chat, and the one
//! transaction that removes its rows.

use rusqlite::{params, Connection, TransactionBehavior};

use super::transcripts::EngineSession;

/// Tables holding rows of one chat, keyed by its session key.
const BY_SESSION_KEY: [&str; 23] = [
    "messages", "active_branches", "activity_log", "agent_sessions", "card_outcome_told", "channel_recalls",
    "chat_move_grants", "chat_tool_limits", "chat_forks", "claude_code_sessions", "codex_sessions", "muse_sessions",
    "provider_sessions", "compaction_markers", "engine_session_log", "heartbeats", "mentions", "owed_answers",
    "local_waits", "pr_waits", "resend_counts", "session_context", "command_runs",
];

/// The same, keyed by topic id.
const BY_TOPIC_ID: [&str; 11] = [
    "agent_assignments", "chat_close_declarations", "compaction_markers", "memory", "open_questions", "system_chats",
    "topic_context_files", "topic_disabled_sources", "topic_goals", "topic_pinned_messages", "unread",
];

/// A card outlives the chat it points at: the link goes, the card stays.
const UNLINK: [(&str, &str); 8] = [
    ("tasks", "assigned_topic_id"),
    ("tasks", "created_by_topic_id"),
    ("tasks", "origin_topic_id"),
    ("tasks", "channel_topic_id"),
    ("tasks", "topic_id"),
    ("tasks", "chat_id"),
    ("task_attempts", "topic_id"),
    ("terminal_sessions", "topic_id"),
];

/// Was this session's chat deleted for good? False on a database without the table.
pub fn is_deleted_chat(db: &Connection, session_key: &str) -> bool {
    db.query_row("SELECT 1 FROM deleted_chats WHERE session_key = ? LIMIT 1", [session_key], |_| Ok(())).is_ok()
}

/// Every engine session this chat had, leaving out an id another chat also recorded.
pub fn engine_sessions(db: &Connection, session_key: &str) -> rusqlite::Result<Vec<EngineSession>> {
    let mut query = db.prepare(
        "SELECT engine, session_id FROM engine_session_log WHERE session_key = ?1
         UNION SELECT 'claude-code', claude_session_id FROM subagents
           WHERE parent_session_key = ?1 AND session_key IS NULL AND runtime = 'claude-code' AND claude_session_id IS NOT NULL
         UNION SELECT 'claude-code', branch_ref FROM chat_forks WHERE session_key = ?1 AND runtime = 'claude-cli' AND branch_ref IS NOT NULL",
    )?;
    let mut found: Vec<EngineSession> =
        query.query_map([session_key], |r| Ok(EngineSession { engine: r.get(0)?, session_id: r.get(1)? }))?.collect::<rusqlite::Result<_>>()?;
    let mut tracked = db.prepare("SELECT jsonl_path FROM claude_code_sessions WHERE session_key = ? AND jsonl_path IS NOT NULL")?;
    for path in tracked.query_map([session_key], |r| r.get::<_, String>(0))? {
        let path = path?;
        let name = path.rsplit('/').next().unwrap_or_default();
        found.push(EngineSession { engine: "claude-code".into(), session_id: name.strip_suffix(".jsonl").unwrap_or(name).to_string() });
    }
    let mut elsewhere = db.prepare("SELECT 1 FROM engine_session_log WHERE session_id = ? AND session_key != ? LIMIT 1")?;
    let mut own = Vec::new();
    for session in found {
        if !own.contains(&session) && !elsewhere.exists(params![session.session_id, session_key])? {
            own.push(session);
        }
    }
    Ok(own)
}

pub fn count_messages(db: &Connection, session_key: &str) -> rusqlite::Result<i64> {
    db.query_row("SELECT COUNT(*) FROM messages WHERE session_key = ?", [session_key], |r| r.get(0))
}

/// Sub-agents with no chat of their own, and how many still work: their row and
/// transcript go with the parent, so one at work stops the deletion.
pub fn subagents(db: &Connection, session_key: &str) -> rusqlite::Result<(i64, i64)> {
    db.query_row(
        "SELECT COUNT(*), COALESCE(SUM(state = 'running'), 0) FROM subagents WHERE parent_session_key = ? AND session_key IS NULL",
        [session_key],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
}

/// Cards of this chat that are not closed yet.
pub fn open_cards(db: &Connection, topic_id: &str) -> rusqlite::Result<Vec<String>> {
    db.prepare(
        "SELECT text FROM tasks WHERE status != 'done' AND COALESCE(archived, 0) = 0 AND (
           assigned_topic_id = ?1 OR topic_id = ?1 OR chat_id = ?1
           OR id IN (SELECT task_id FROM task_attempts WHERE topic_id = ?1 AND state = 'running')
         ) ORDER BY created_at",
    )?
    .query_map([topic_id], |r| r.get(0))?
    .collect()
}

pub fn child_chats(db: &Connection, session_key: &str, topic_id: &str) -> rusqlite::Result<i64> {
    db.query_row(
        "SELECT COUNT(*) FROM (
           SELECT session_key FROM subagents WHERE parent_session_key = ?1 AND session_key IS NOT NULL
           UNION SELECT session_key FROM topics WHERE parent_id = ?2
           UNION SELECT session_key FROM chat_forks WHERE parent_topic_id = ?2)",
        [session_key, topic_id],
        |r| r.get(0),
    )
}

/// The rows of the chat, in one transaction, with the freed pages zeroed so the
/// text does not linger in the file. `db` is a connection of the deletion's own:
/// its settings are nobody else's.
pub fn remove_rows(db: &mut Connection, session_key: &str, topic_id: &str, now: &str) -> rusqlite::Result<()> {
    db.pragma_update(None, "foreign_keys", true)?;
    db.query_row("PRAGMA secure_delete = ON", [], |_| Ok(()))?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (key, id) = ([session_key], [topic_id]);
    // A fork not started yet would resume this chat's transcript, which is gone: it starts from its own copy.
    tx.execute("DELETE FROM chat_forks WHERE parent_topic_id = ?", id)?;
    for (table, column) in UNLINK {
        tx.execute(&format!("UPDATE {table} SET {column} = NULL WHERE {column} = ?"), id)?;
    }
    for table in ["subagent_reported_turns", "subagent_started_turns", "subagent_remote_spend"] {
        let sql = format!("DELETE FROM {table} WHERE subagent_id IN (SELECT id FROM subagents WHERE parent_session_key = ?1 OR session_key = ?1)");
        tx.execute(&sql, key)?;
    }
    // The children stay, on their own: only the link goes.
    tx.execute("DELETE FROM subagents WHERE parent_session_key = ?1 OR session_key = ?1", key)?;
    tx.execute("DELETE FROM subagent_cap_raise WHERE parent_session_key = ?", key)?;
    tx.execute("DELETE FROM handoffs WHERE from_session = ?1 OR to_session = ?1", key)?;
    tx.execute("DELETE FROM chat_close_handoffs WHERE from_topic_id = ?1 OR to_topic_id = ?1", id)?;
    // The spend stays counted; nothing in it names the chat any more.
    tx.execute("UPDATE usage_records SET topic_id = NULL, label = NULL, session_key = 'deleted' WHERE session_key = ?", key)?;
    // What still pointed at the chat by name: a wait would wake it, a grant would only say where it came from.
    tx.execute("DELETE FROM mail_waits WHERE owner_kind = 'chat' AND owner_id = ?", key)?;
    for (table, column) in [("terminal_sessions", "parent_session_key"), ("tool_grants", "created_by_session"), ("project_tool_grants", "created_by_session")] {
        tx.execute(&format!("UPDATE {table} SET {column} = NULL WHERE {column} = ?"), key)?;
    }
    for table in BY_SESSION_KEY {
        tx.execute(&format!("DELETE FROM {table} WHERE session_key = ?"), key)?;
    }
    for table in BY_TOPIC_ID {
        tx.execute(&format!("DELETE FROM {table} WHERE topic_id = ?"), id)?;
    }
    tx.execute("DELETE FROM topic_links WHERE source_id = ?1 OR target_id = ?1", id)?;
    tx.execute("DELETE FROM notification_log WHERE target_id = ?1 OR target_id = ?2", [topic_id, session_key])?;
    tx.execute("DELETE FROM subject_attention WHERE subject = 'topic:' || ?", id)?;
    tx.execute("DELETE FROM grants WHERE resource_type = 'topic' AND resource_id = ?", id)?;
    tx.execute("DELETE FROM share_links WHERE resource_type = 'topic' AND resource_id = ?", id)?;
    tx.execute("DELETE FROM retirements WHERE ref_id = ?", id)?;
    tx.execute("DELETE FROM ui_state WHERE instr(key, ?) > 0", id)?;
    tx.execute("INSERT OR REPLACE INTO deleted_chats (session_key, deleted_at) VALUES (?, ?)", [session_key, now])?;
    tx.execute("DELETE FROM topics WHERE id = ?", id)?;
    tx.commit()?;
    // PASSIVE moves the zeroed pages into the file without waiting for anybody:
    // TRUNCATE would wait for Litestream's read lock and stop every write.
    if let Err(error) = db.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(())) {
        eprintln!("[delete-chat] {topic_id}: checkpoint: {error}");
    }
    Ok(())
}
