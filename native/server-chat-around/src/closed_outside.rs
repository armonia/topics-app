//! A turn's row closed by something other than the turn
//! (`server/lib/closed-outside.ts`): the stale-stream sweeper and the end of a
//! reattach leg. Writes `messages`, which the chat entry owns too: these run in
//! the process that writes that table.

use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, params, types::Value as SqlValue, Connection, OptionalExtension};

use crate::ports::{BusyWrites, ClosedOutsidePorts, ColumnCodec};
use crate::tool_output_store::text::parse_js;

/// Why the sweeper closes a turn: `{text, cause, at}`.
#[derive(Debug, Clone)]
pub struct Interruption {
    pub text: String,
    pub cause: String,
    pub at: String,
}

/// The stale-stream sweeper's `finalizeMessage`.
pub fn finalize_stale_row(
    db: &Connection,
    ports: &dyn ClosedOutsidePorts,
    codec: &dyn ColumnCodec,
    message_id: &str,
    marker: Option<&str>,
    interruption: &Interruption,
) -> rusqlite::Result<()> {
    match marker {
        None => db.execute("UPDATE messages SET partial = 0, streamed_at = NULL, end_reason = 'closed-outside' WHERE id = ?", params![message_id])?,
        Some(marker) => db.execute(
            "UPDATE messages SET partial = 0, streamed_at = NULL, end_reason = 'closed-outside', content = ? WHERE id = ?",
            params![marker, message_id],
        )?,
    };
    // Why the turn ended, on the row. An unreadable row is left alone.
    let verdict = || -> Result<(), String> {
        let said = |e: rusqlite::Error| e.to_string();
        let raw = db
            .query_row("SELECT blocks FROM messages WHERE id = ?", params![message_id], |r| r.get::<_, SqlValue>(0))
            .optional()
            .map_err(said)?
            .map(|v| codec.decode(&v))
            .transpose()?
            .flatten()
            .filter(|raw| !raw.is_empty());
        let parsed = raw.as_deref().map(parse_js).transpose().map_err(|e| e.to_string())?;
        let input = json!({ "text": interruption.text, "cause": interruption.cause, "at": interruption.at });
        if let Some(timeline) = ports.timeline_with_interrupted_verdict(parsed.as_ref(), &input) {
            let text = topics_server_core::js::stringify(&Value::Array(timeline));
            db.execute("UPDATE messages SET blocks = ? WHERE id = ?", params![codec.encode(&text), message_id]).map_err(said)?;
        }
        Ok(())
    };
    if let Err(error) = verdict() {
        eprintln!("[StaleStream] verdict not written on {message_id}: {error}");
    }
    Ok(())
}

/// [`finalize_stale_row`] as the sweep's timer calls it: a busy database defers the write.
pub fn finalize_stale_row_when_free(
    busy: &dyn BusyWrites,
    ports: std::sync::Arc<dyn ClosedOutsidePorts + Send + Sync>,
    codec: std::sync::Arc<dyn ColumnCodec + Send + Sync>,
    message_id: String,
    marker: Option<String>,
    interruption: Interruption,
) {
    let label = format!("stale-stream close of {message_id}");
    busy.write_when_free(
        &label,
        Box::new(move |db| finalize_stale_row(db, ports.as_ref(), codec.as_ref(), &message_id, marker.as_deref(), &interruption)),
    );
}

/// The leg ended on a turn still open: its row is lit again for the next reattach.
pub fn relight_reattached_row(db: &Connection, session_key: &str) -> rusqlite::Result<()> {
    db.execute(
        "UPDATE messages SET partial = 1, end_reason = NULL WHERE id = (
       SELECT id FROM messages WHERE session_key = ? AND role = 'assistant'
         AND (COALESCE(end_reason, '') <> 'done' OR latency_ms IS NOT NULL)
       ORDER BY sort_order DESC LIMIT 1)",
        params![session_key],
    )?;
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ReattachLegEnd {
    pub relit: bool,
    pub closed: usize,
}

/// The end of a reattach leg. `broker_says` is what the claude-code broker
/// answered (`open`, `idle`, `unknown`), `None` when it is down or failed.
/// Never fails: nobody awaits it.
pub fn end_reattach_leg(db: &Connection, ports: &dyn ClosedOutsidePorts, session_key: &str, broker_says: Option<&str>) -> ReattachLegEnd {
    if broker_says == Some("open") {
        // At worst the next reattach opens a new row.
        let _ = relight_reattached_row(db, session_key);
        eprintln!("[chat-reattach] {session_key}: the leg is over but the turn is still open (a question on screen), its row stays live");
        return ReattachLegEnd { relit: true, closed: 0 };
    }
    // A failure here is caught by the next boot's reset.
    let closed = db
        .execute("UPDATE messages SET partial = 0, streamed_at = NULL, end_reason = 'closed-outside' WHERE session_key = ? AND partial = 1", params![session_key])
        .unwrap_or(0);
    if closed > 0 {
        ports.explain_cut_turn(db, session_key);
        if let Some(topic_id) = ports.topic_id_of_session(session_key) {
            ports.broadcast_to_all(ports.thread_changed_frame(&topic_id, session_key));
        }
    }
    ReattachLegEnd { relit: false, closed }
}
