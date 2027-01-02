//! `server/services/archive-topic.ts`: archiving a topic, whole, in one place,
//! and undoing it.

use serde_json::{json, Value};

use super::util::truthy;
use crate::ports::ArchiveHost;

#[derive(Debug, Default, PartialEq)]
pub struct ArchiveResult {
    pub ok: bool,
    pub not_found: bool,
    pub already_archived: bool,
    /// An unread badge was left on an already archived topic and is now cleared.
    pub repaired: bool,
    /// Archived, but `ui_state` still names the topic.
    pub purge_error: Option<String>,
    pub topic: Option<Value>,
}

/// Why an open question is cancelled, shown in the chat.
const ARCHIVED_REASON: &str = "il topic e' stato archiviato"; // allow-italian: user-facing reason shown in the chat

fn mark(topic: &mut Value, archived: bool, now: &str) {
    if let Some(map) = topic.as_object_mut() {
        map.insert("archived".into(), archived.into());
        map.insert("updatedAt".into(), now.into());
    }
}

/// Convergent: run on an archived topic it repairs what was left. An `Err` is a
/// write that failed, as a throw does in Bun.
pub fn archive_topic_fully(host: &dyn ArchiveHost, topic_id: &str, now: &str) -> Result<ArchiveResult, String> {
    let Some(mut topic) = host.topic_by_id(topic_id) else { return Ok(ArchiveResult { not_found: true, ..Default::default() }) };
    host.stop_processes(topic_id);
    host.stop_chat_processes(topic_id);
    let already = truthy(topic.get("archived"));

    if !already {
        mark(&mut topic, true, now);
        host.save_topic(&topic)?;
        host.broadcast(json!({ "type": "topic:archived", "topic": topic }));
    }

    // Unread to zero here: an archived topic can never be opened again.
    let stale = host.unread_count(topic_id) > 0.0;
    if !already || stale {
        host.save_unread(topic_id, now, 0)?;
    }

    let purge = host.purge_from_ui_state(topic_id);

    let session = topic.get("sessionKey").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    if let Some(session) = &session {
        host.park_claude_session(session);
        host.cancel_pending_ask(session, ARCHIVED_REASON);
    }
    host.set_attention_closed(topic_id, true);
    host.record_retirement(topic_id, now);
    host.drop_evidence(topic_id);

    Ok(ArchiveResult {
        ok: true,
        not_found: false,
        already_archived: already,
        repaired: already && stale,
        purge_error: purge.err(),
        topic: Some(topic),
    })
}

pub fn reopen_topic_fully(host: &dyn ArchiveHost, topic_id: &str, now: &str) -> Result<Option<Value>, String> {
    let Some(mut topic) = host.topic_by_id(topic_id) else { return Ok(None) };
    mark(&mut topic, false, now);
    host.save_topic(&topic)?;
    host.broadcast(json!({ "type": "topic:archived", "topic": topic }));
    host.restore_in_ui_state(topic_id);
    host.clear_retirement(topic_id);
    host.set_attention_closed(topic_id, false);
    Ok(Some(topic))
}
