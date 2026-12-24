//! `server/lib/side-question.ts`: an ephemeral question and every row that
//! points at it are deleted.
//!
//! This walks every table of the database, so it is not a write of one owner:
//! whoever wires it decides where it runs.

use topics_server_core::rusqlite::{params_from_iter, Connection, OptionalExtension, Result};

use super::parse_time;
use crate::ports::{SideHost, SideTopic};

const SIDE_QUESTION_TTL_MS: f64 = (10 * 60 * 1000) as f64;
const SESSION_COLUMNS: [&str; 2] = ["session_key", "parent_session_key"];
const TOPIC_COLUMNS: [&str; 8] = ["topic_id", "assigned_topic_id", "created_by_topic_id", "source_id", "target_id", "entity_id", "parent_id", "parent_topic_id"];

fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// Deletes every persisted reference to the question and its CLI session.
pub fn delete_side_question(db: &Connection, host: &dyn SideHost, topic: &SideTopic) -> std::result::Result<(), String> {
    let said = |e: topics_server_core::rusqlite::Error| e.to_string();
    if !topic.id.starts_with(&host.prefix()) {
        return Err("not an ephemeral side question".into());
    }
    if host.is_streaming(&topic.session_key) {
        return Err("side question is still running".into());
    }
    let runtime: Option<Option<String>> =
        db.query_row("SELECT runtime FROM chat_forks WHERE session_key = ?", [&topic.session_key], |r| r.get(0)).optional().map_err(said)?;
    if runtime.flatten().as_deref() != Some("claude-cli") {
        return Err("not a Claude side question".into());
    }
    host.discard_session(&topic.session_key)?;
    host.stop_processes(&topic.id);
    delete_rows(db, topic).map_err(said)
}

fn delete_rows(db: &Connection, topic: &SideTopic) -> Result<()> {
    let tables: Vec<String> = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")?
        .query_map([], |r| r.get(0))?
        .collect::<Result<_>>()?;
    let transaction = db.unchecked_transaction()?;
    transaction.execute_batch("PRAGMA defer_foreign_keys = ON")?;
    for name in tables {
        let columns: Vec<String> =
            transaction.prepare(&format!("PRAGMA table_info({})", quote(&name)))?.query_map([], |r| r.get(1))?.collect::<Result<_>>()?;
        let has = |column: &str| columns.iter().any(|c| c == column);
        let mut predicates = Vec::new();
        let mut values: Vec<String> = Vec::new();
        for column in SESSION_COLUMNS.iter().filter(|c| has(c)) {
            predicates.push(format!("{} = ?", quote(column)));
            values.push(topic.session_key.clone());
        }
        for column in TOPIC_COLUMNS.iter().filter(|c| has(c)) {
            predicates.push(format!("{} = ?", quote(column)));
            values.push(topic.id.clone());
        }
        if name == "notification_log" && has("target_kind") && has("target_id") {
            predicates.push("(target_kind = 'topic' AND target_id = ?)".into());
            values.push(topic.id.clone());
        }
        if name == "notification_log" && has("group_key") {
            predicates.push("group_key = ?".into());
            values.push(format!("topic:{}", topic.id));
        }
        if name == "subject_attention" && has("subject") {
            predicates.push("subject = ?".into());
            values.push(format!("topic:{}", topic.id));
        }
        if !predicates.is_empty() {
            transaction.execute(&format!("DELETE FROM {} WHERE {}", quote(&name), predicates.join(" OR ")), params_from_iter(values))?;
        }
    }
    transaction.execute("DELETE FROM topics WHERE id = ?", [&topic.id])?;
    transaction.commit()
}

/// Removes the stale questions, at boot and before a new one is opened.
pub fn cleanup_stale_side_questions(db: &Connection, host: &dyn SideHost) -> Result<usize> {
    let cutoff = host.now_ms() - SIDE_QUESTION_TTL_MS;
    let from = host.prefix();
    // The range of the prefix on the primary key: the last character, plus one.
    let mut to = from.clone();
    let Some(last) = to.pop() else { return Ok(0) };
    to.push(char::from_u32(u32::from(last) + 1).unwrap_or(char::MAX));
    let ids: Vec<String> = db.prepare("SELECT id FROM topics WHERE id >= ? AND id < ?")?.query_map([&from, &to], |r| r.get(0))?.collect::<Result<_>>()?;
    let mut removed = 0;
    for topic in ids.iter().filter_map(|id| host.topic(db, id)) {
        if host.is_streaming(&topic.session_key) {
            continue;
        }
        let created = parse_time(&topic.created_at);
        if !created.is_finite() || created >= cutoff {
            continue;
        }
        // One that cannot go must not keep the others.
        match delete_side_question(db, host, &topic) {
            Ok(()) => removed += 1,
            Err(error) => eprintln!("[side-question] stale {} not removed: {error}", topic.id),
        }
    }
    Ok(removed)
}
