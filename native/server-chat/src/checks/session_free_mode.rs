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
    if previous.as_deref() == Some(FREE_AUTONOMY_LEVEL) && text(&topic, "permissionPolicy") == Some(FREE_AUTONOMY_LEVEL) {
        return Ok(Some(FreeModeChange { topic, previous, changed: false }));
    }
    let Some(object) = topic.as_object_mut() else { return Ok(None) };
    object.insert("autonomyLevel".into(), FREE_AUTONOMY_LEVEL.into());
    // The policy sits above the level: without this a chat that follows «Approva
    // per me» would keep meeting the reviewer once freed.
    object.insert("permissionPolicy".into(), FREE_AUTONOMY_LEVEL.into());
    object.insert("updatedAt".into(), now_iso.into());
    host.save_topic(&topic)?;
    host.broadcast(serde_json::json!({ "type": "topic:updated", "topic": topic }));
    Ok(Some(FreeModeChange { topic, previous, changed: true }))
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use serde_json::json;

    use super::*;

    struct Fake {
        topic: Value,
        saved: RefCell<Vec<Value>>,
    }

    impl FreeModeHost for Fake {
        fn permission_mode_asks(&self, level: &str) -> bool {
            level != "yolo"
        }
        fn topic_by_session_key(&self, _: &str) -> Option<Value> {
            Some(self.topic.clone())
        }
        fn save_topic(&self, topic: &Value) -> Result<(), String> {
            self.saved.borrow_mut().push(topic.clone());
            Ok(())
        }
        fn broadcast(&self, _: Value) {}
    }

    /// An old `yolo` level under «Approva per me» is not free yet: the policy is written.
    #[test]
    fn freeing_a_chat_writes_the_policy_too() {
        for (topic, changes) in [(json!({ "autonomyLevel": "yolo" }), true), (json!({ "autonomyLevel": "yolo", "permissionPolicy": "yolo" }), false)] {
            let fake = Fake { topic, saved: RefCell::default() };
            let change = switch_session_to_free(&fake, "k", "now").unwrap().unwrap();
            assert_eq!(change.changed, changes);
            assert_eq!(change.topic["permissionPolicy"], "yolo");
            assert_eq!(fake.saved.borrow().len(), usize::from(changes));
        }
    }
}
