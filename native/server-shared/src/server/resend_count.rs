//! `server/lib/resend-count.ts`: how many times the resume sweep has resent a
//! message.
//!
//! Writes one table: `resend_counts`. Reads `messages`.

use serde_json::Value;
use topics_server_core::js;
use topics_server_core::rusqlite::{params, Connection, OptionalExtension};

use crate::ports::MessageBlob;

/// The tables this module writes.
pub const OWNED_TABLES: &[&str] = &["resend_counts"];

/// The resends a chain has spent, and the message its next resend sends.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResendChain {
    pub message_id: String,
    pub attempts: f64,
    pub free_probes: f64,
}

/// The chain whose next resend would send `last_user_id`; `None` when no resend
/// ever sent it.
pub fn resend_chain_of(db: &Connection, session_key: &str, last_user_id: &str) -> topics_server_core::rusqlite::Result<Option<ResendChain>> {
    let row = db
        .query_row(
            "SELECT message_id, attempts, free_probes, last_copy_id FROM resend_counts
              WHERE session_key = ?1 AND (message_id = ?2 OR last_copy_id = ?2)
              ORDER BY message_id = ?2 DESC LIMIT 1",
            [session_key, last_user_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?, r.get::<_, f64>(2)?, r.get::<_, Option<String>>(3)?)),
        )
        .optional()?;
    let Some((message_id, attempts, free_probes, copy)) = row else { return Ok(None) };
    if let Some(copy) = copy.filter(|c| !c.is_empty()) {
        if answered(db, session_key, &copy)? {
            return Ok(Some(ResendChain { message_id: last_user_id.to_string(), attempts: 0.0, free_probes: 0.0 }));
        }
    }
    Ok(Some(ResendChain { message_id, attempts, free_probes }))
}

/// Some resend of this chat was counted.
pub fn chat_has_counts(db: &Connection, session_key: &str) -> topics_server_core::rusqlite::Result<bool> {
    Ok(db.query_row("SELECT 1 FROM resend_counts WHERE session_key = ? LIMIT 1", [session_key], |_| Ok(())).optional()?.is_some())
}

/// The resend number a `ripreso` block stands for.
fn attempt_of(block: &Value) -> f64 {
    if block.get("kind").and_then(Value::as_str) != Some("ripreso") {
        return 0.0;
    }
    block.get("attempt").and_then(Value::as_f64).filter(|a| *a > 0.0).unwrap_or(1.0)
}

/// The highest resend number among a row's blocks.
pub fn attempts_on_row(blocks: &Value) -> f64 {
    blocks.as_array().map_or(0.0, |b| b.iter().map(attempt_of).fold(0.0, f64::max))
}

/// A chain longer than this is cyclic or corrupt.
const CHAIN_WALK_LIMIT: usize = 64;

/// How many resends the chain ending at `last_id` spent, read off `parent_id`.
pub fn attempts_in_chain(db: &Connection, blobs: &dyn MessageBlob, session_key: &str, last_id: &str) -> topics_server_core::rusqlite::Result<f64> {
    let mut max: f64 = 0.0;
    let mut id = Some(last_id.to_string());
    for hop in 0..CHAIN_WALK_LIMIT {
        let Some(current) = id.filter(|i| !i.is_empty()) else { break };
        let row = db
            .query_row("SELECT role, blocks, parent_id FROM messages WHERE id = ? AND session_key = ?", [current.as_str(), session_key], |r| {
                let role: Option<String> = r.get(0)?;
                // A block that cannot be read counts as none.
                let text = blobs.decode_col(r.get_ref(1)?).ok().flatten();
                Ok((role, text, r.get::<_, Option<String>>(2)?))
            })
            .optional()?;
        let Some((role, blocks, parent)) = row else { break };
        if role.as_deref() == Some("assistant") {
            let blocks = blocks.and_then(|t| serde_json::from_str::<Value>(&t).ok()).unwrap_or(Value::Null);
            let n = attempts_on_row(&blocks);
            if n == 0.0 && hop > 0 {
                break;
            }
            max = max.max(n);
        }
        id = parent;
    }
    Ok(max)
}

/// A turn after this copy of the message ended by itself.
fn answered(db: &Connection, session_key: &str, copy_id: &str) -> topics_server_core::rusqlite::Result<bool> {
    Ok(db
        .query_row(
            "SELECT 1 FROM messages
              WHERE session_key = ?1 AND role = 'assistant' AND end_reason = 'done' AND latency_ms IS NOT NULL
                AND rowid > (SELECT rowid FROM messages WHERE id = ?2 AND session_key = ?1)
              LIMIT 1",
            [session_key, copy_id],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

/// A whole count is bound as an integer, as `bun:sqlite` does.
fn whole(n: f64) -> topics_server_core::rusqlite::types::Value {
    use topics_server_core::rusqlite::types::Value as Sql;
    if n.fract() == 0.0 && n.abs() <= 4_503_599_627_370_496.0 {
        Sql::Integer(n as i64)
    } else {
        Sql::Real(n)
    }
}

/// The count after a resend. The last copy stays until [`note_resend_copy`].
pub fn record_resend(db: &Connection, session_key: &str, chain: &ResendChain) -> topics_server_core::rusqlite::Result<()> {
    db.execute(
        "INSERT INTO resend_counts (message_id, session_key, attempts, free_probes, updated_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(message_id) DO UPDATE SET attempts = excluded.attempts, free_probes = excluded.free_probes, updated_at = excluded.updated_at",
        params![chain.message_id, session_key, whole(chain.attempts), whole(chain.free_probes), js::iso_time(js::now_ms())],
    )?;
    Ok(())
}

/// The copy a resend just wrote.
pub fn note_resend_copy(db: &Connection, session_key: &str, message_id: &str, copy_id: &str) -> topics_server_core::rusqlite::Result<()> {
    db.execute("UPDATE resend_counts SET last_copy_id = ? WHERE message_id = ? AND session_key = ?", [copy_id, message_id, session_key])?;
    Ok(())
}
