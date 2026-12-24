//! `server/boot/resolve-context-topic.ts`: the topic that owns a browser context.

use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};

use crate::jsx;
use crate::ports::{ContextPorts, TopicView};

/// `findTopicIdByBrowserContextId`.
pub fn find_topic_id_by_browser_context_id(db: &Connection, context_id: &str) -> rusqlite::Result<Option<String>> {
    db.query_row(
        "SELECT id FROM topics WHERE browser_state IS NOT NULL AND json_valid(browser_state) AND json_extract(browser_state, '$.contextId') = ? LIMIT 1",
        [context_id],
        |row| row.get(0),
    )
    .optional()
}

/// `resolveContextTopic`: full id, then `browserState.contextId`, then id prefix.
pub fn resolve_context_topic(db: &Connection, ports: &dyn ContextPorts, context_id: &str) -> rusqlite::Result<Option<TopicView>> {
    let prefix = |id: &str| id.encode_utf16().take(8).collect::<Vec<_>>();
    if let Some(topic) = ports.topic_by_session_key(&format!("topic:{context_id}")) {
        if prefix(&topic.id) == context_id.encode_utf16().collect::<Vec<_>>() {
            return Ok(Some(topic));
        }
    }
    if let Some(topic) = ports.topic_by_id(context_id) {
        return Ok(Some(topic));
    }
    if let Some(id) = find_topic_id_by_browser_context_id(db, context_id)?.filter(|id| !id.is_empty()) {
        return Ok(ports.topic_by_id(&id));
    }
    if jsx::len(context_id) != 8 {
        return Ok(None);
    }
    let id: Option<String> = db.query_row("SELECT id FROM topics WHERE substr(id, 1, 8) = ? LIMIT 1", [context_id], |row| row.get(0)).optional()?;
    Ok(id.and_then(|id| ports.topic_by_id(&id)))
}

/// The `onNavigate` hook: records the last URL on the owning topic. Failures are logged.
pub fn persist_navigation(db: &Connection, ports: &dyn ContextPorts, context_id: &str, url: &str, viewport: &Value) {
    let saved = resolve_context_topic(db, ports, context_id).map_err(|e| e.to_string()).and_then(|topic| match topic {
        // A temporary or standalone context.
        None => Ok(()),
        Some(topic) => ports.set_topic_browser_state(
            &topic.id,
            &json!({ "url": url, "contextId": context_id, "lastActiveAt": jsx::now_ms(), "viewport": viewport }),
        ),
    });
    if let Err(error) = saved {
        eprintln!("[server] onNavigate persist failed for {context_id}: {error}");
    }
}
