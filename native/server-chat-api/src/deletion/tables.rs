//! `server/lib/chat-rows.ts`: which rows of the database die with a chat, and
//! which survive it.
//!
//! "Delete forever" removes the first ones and reads the second ones, ALL of
//! them, to learn who else names a file. The tables are asked to the database,
//! never listed by hand: a table born tomorrow is read whole until someone says
//! which of its rows belong to a chat, so forgetting it keeps files, never
//! loses them.

use rusqlite::{params, Connection, TransactionBehavior};

/// Tables holding rows of one chat, keyed by its session key.
pub(super) const BY_SESSION_KEY: [&str; 23] = [
    "messages", "active_branches", "activity_log", "agent_sessions", "card_outcome_told", "channel_recalls",
    "chat_move_grants", "chat_tool_limits", "chat_forks", "claude_code_sessions", "codex_sessions", "muse_sessions",
    "provider_sessions", "compaction_markers", "engine_session_log", "heartbeats", "mentions", "owed_answers",
    "local_waits", "pr_waits", "resend_counts", "session_context", "command_runs",
];

/// The same, keyed by topic id.
pub(super) const BY_TOPIC_ID: [&str; 11] = [
    "agent_assignments", "chat_close_declarations", "compaction_markers", "memory", "open_questions", "system_chats",
    "topic_context_files", "topic_disabled_sources", "topic_goals", "topic_pinned_messages", "unread",
];

const NOT_OWN_SUBAGENT: &str = "subagent_id NOT IN (SELECT id FROM subagents WHERE parent_session_key = $key OR session_key = $key)";

/// The rows of the chat that no `session_key` or `topic_id` column alone tells
/// apart: what survives. `t` is the table, `$key` the session key, `$id` the topic id.
const SURVIVING: [(&str, &str); 18] = [
    ("message_tool_outputs", "NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = t.message_id AND m.session_key = $key)"),
    ("chat_forks", "parent_topic_id IS NOT $id"),
    ("topic_goal_steps", "goal_id NOT IN (SELECT id FROM topic_goals WHERE topic_id = $id)"),
    ("topics", "id IS NOT $id"),
    ("ui_state", "instr(key, $id) = 0"),
    ("subagents", "parent_session_key IS NOT $key AND session_key IS NOT $key"),
    ("subagent_reported_turns", NOT_OWN_SUBAGENT),
    ("subagent_started_turns", NOT_OWN_SUBAGENT),
    ("subagent_remote_spend", NOT_OWN_SUBAGENT),
    ("subagent_cap_raise", "parent_session_key IS NOT $key"),
    ("handoffs", "from_session IS NOT $key AND to_session IS NOT $key"),
    ("chat_close_handoffs", "from_topic_id IS NOT $id AND to_topic_id IS NOT $id"),
    ("usage_records", "session_key IS NOT $key"),
    ("mail_waits", "NOT (owner_kind IS 'chat' AND owner_id IS $key)"),
    ("topic_links", "source_id IS NOT $id AND target_id IS NOT $id"),
    ("notification_log", "target_id IS NOT $id AND target_id IS NOT $key"),
    ("share_links", "NOT (resource_type IS 'topic' AND resource_id IS $id)"),
    ("retirements", "ref_id IS NOT $id"),
];

/// Columns of a dying row that speak for something that stays. A sub-agent's row
/// names its parent, so it goes with it, but the chat born of it lives on, and
/// its working folder may be written nowhere else: table, columns, rule.
const OUTLIVING: [(&str, &str, &str); 1] =
    [("subagents", "cwd", "parent_session_key IS $key AND session_key IS NOT NULL AND session_key IS NOT $key")];

/// The deletion's own bookkeeping: nothing in it is anybody naming a file.
const BOOKKEEPING: [&str; 3] = ["chat_deletion_watch", "chat_deletion_touched", "deleted_chats"];

pub(super) struct Surviving {
    pub name: String,
    /// False for a `WITHOUT ROWID` table: it cannot be paged or watched by row.
    pub rowid: bool,
    /// `SELECT` of the rows that outlive the chat.
    pub sql: String,
}

/// Every table that can hold text, the search indexes apart (they copy rows read here).
pub(super) fn surviving_tables(db: &Connection) -> rusqlite::Result<Vec<Surviving>> {
    let mut query = db.prepare(
        "SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite!_%' ESCAPE '!' ORDER BY name",
    )?;
    let tables: Vec<(String, bool)> = query.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
    let surviving = |(name, without_rowid): (String, bool)| {
        let mut rules = Vec::new();
        if BY_SESSION_KEY.contains(&name.as_str()) {
            rules.push("session_key IS NOT $key");
        }
        if BY_TOPIC_ID.contains(&name.as_str()) {
            rules.push("topic_id IS NOT $id");
        }
        rules.extend(SURVIVING.iter().filter(|(table, _)| *table == name).map(|(_, rule)| *rule));
        let rowid = !without_rowid;
        let number = if rowid { "t.rowid AS _row, " } else { "" };
        let rule = if rules.is_empty() { "1".into() } else { rules.join(" AND ") };
        let select = |columns: &str, rule: &str| {
            let sql = format!("SELECT {number}{columns} FROM \"{name}\" AS t WHERE {rule}");
            Surviving { name: name.clone(), rowid, sql }
        };
        let outliving = OUTLIVING.iter().filter(|(table, ..)| *table == name).map(|(_, columns, rule)| select(columns, rule));
        std::iter::once(select("t.*", &rule)).chain(outliving).collect::<Vec<_>>()
    };
    Ok(tables.into_iter().filter(|(name, _)| !BOOKKEEPING.contains(&name.as_str())).flat_map(surviving).collect())
}

fn drop_watch_triggers(db: &Connection) -> rusqlite::Result<()> {
    let mut query = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_cdw_%'")?;
    let triggers: Vec<String> = query.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
    for name in triggers {
        db.execute_batch(&format!("DROP TRIGGER IF EXISTS \"{name}\""))?;
    }
    Ok(())
}

/// From here to [`end_watch`], triggers record every row written in any table,
/// so a file named meanwhile is seen. They exist only while a deletion runs, and
/// they are persistent, not TEMP: a write from any connection or process is seen.
/// `stale` is the start before which a watch is a dead one.
pub fn begin_watch(db: &mut Connection, now: &str, stale: &str) -> rusqlite::Result<i64> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute("DELETE FROM chat_deletion_watch WHERE started_at < ?", params![stale])?;
    tx.execute("INSERT INTO chat_deletion_watch (started_at) VALUES (?)", params![now])?;
    let id = tx.last_insert_rowid();
    for Surviving { name, .. } in surviving_tables(&tx)?.into_iter().filter(|t| t.rowid) {
        for (suffix, event) in [("i", "INSERT"), ("u", "UPDATE")] {
            tx.execute_batch(&format!(
                "CREATE TRIGGER IF NOT EXISTS \"trg_cdw_{name}_{suffix}\" AFTER {event} ON \"{name}\"
                   WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
                     INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('{name}', NEW.rowid);
                   END"
            ))?;
        }
    }
    tx.commit()?;
    Ok(id)
}

pub fn end_watch(db: &mut Connection, id: i64) -> rusqlite::Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute("DELETE FROM chat_deletion_watch WHERE id = ?", [id])?;
    if !tx.prepare("SELECT 1 FROM chat_deletion_watch LIMIT 1")?.exists([])? {
        drop_watch_triggers(&tx)?;
        tx.execute("DELETE FROM chat_deletion_touched", [])?;
    }
    tx.commit()
}

/// At boot: a server that died half way left its watch on. A deletion still
/// running elsewhere finds its watch gone and keeps every file (`files.rs`).
pub fn clear_watches(db: &mut Connection) -> rusqlite::Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    drop_watch_triggers(&tx)?;
    tx.execute("DELETE FROM chat_deletion_watch", [])?;
    tx.execute("DELETE FROM chat_deletion_touched", [])?;
    tx.commit()
}
