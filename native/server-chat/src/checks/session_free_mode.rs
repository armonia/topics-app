//! `server/lib/session-free-mode.ts`: the session stops asking, from now on.

use serde_json::Value;

use super::util::text;
use crate::ports::FreeModeHost;

pub const FREE_AUTONOMY_LEVEL: &str = "yolo";
const KNOWN_LEVELS: [&str; 3] = ["ask", "auto-apply", "yolo"];

/// May this level be granted without asking? Unknown levels keep asking.
pub fn session_is_free(level: Option<&str>, host: &dyn FreeModeHost) -> bool {
    level.is_some_and(|l| KNOWN_LEVELS.contains(&l) && !host.permission_mode_asks(l))
}

#[derive(Debug, Clone)]
pub struct FreeModeChange {
    pub topic: Value,
    pub previous: Option<String>,
    pub changed: bool,
}

/// `None` when the session has no topic.
pub fn switch_session_to_free(host: &dyn FreeModeHost, session_key: &str, now_iso: &str) -> Result<Option<FreeModeChange>, String> {
    let Some(mut topic) = host.topic_by_session_key(session_key) else { return Ok(None) };
    let previous = text(&topic, "autonomyLevel").map(str::to_string);
    let policies = host.has_permission_policies();
    if previous.as_deref() == Some(FREE_AUTONOMY_LEVEL) && (!policies || text(&topic, "permissionPolicy") == Some(FREE_AUTONOMY_LEVEL)) {
        return Ok(Some(FreeModeChange { topic, previous, changed: false }));
    }
    let Some(object) = topic.as_object_mut() else { return Ok(None) };
    object.insert("autonomyLevel".into(), FREE_AUTONOMY_LEVEL.into());
    // The permission policy sits above the level: a chat that follows a reviewing default would otherwise keep meeting the reviewer.
    if policies {
        object.insert("permissionPolicy".into(), FREE_AUTONOMY_LEVEL.into());
    }
    object.insert("updatedAt".into(), now_iso.into());
    host.save_topic(&topic)?;
    host.broadcast(serde_json::json!({ "type": "topic:updated", "topic": topic }));
    Ok(Some(FreeModeChange { topic, previous, changed: true }))
}
