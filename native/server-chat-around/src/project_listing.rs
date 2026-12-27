//! A chat that is the only one of its project is `listed`
//! (`server/lib/project-listing.ts`). Reads `tasks`; writes nothing: the caller
//! saves the topic.

use serde_json::Value;
use topics_server_core::rusqlite::{params, Connection, OptionalExtension};

use crate::ports::ProjectTopics;
use crate::tool_output_store::text::truthy;

/// A board card's session: its card shows it, never a sidebar row.
fn is_card_session(db: &Connection, topic_id: Option<&str>) -> bool {
    db.query_row("SELECT 1 FROM tasks WHERE topic_id = ? OR assigned_topic_id = ? LIMIT 1", params![topic_id, topic_id], |_| Ok(()))
        .optional()
        .is_ok_and(|row| row.is_some())
}

fn id(topic: &Value) -> Option<&str> {
    topic.get("id").and_then(Value::as_str)
}

/// A chat that can hold its project in the sidebar.
fn can_hold(db: &Connection, t: &Value) -> bool {
    !truthy(t.get("archived")) && !truthy(t.get("standalone")) && !is_card_session(db, id(t))
}

fn project_of(topic: &Value) -> Option<&str> {
    topic.get("projectPath").and_then(Value::as_str).filter(|p| !p.is_empty())
}

fn mark(topic: &mut Value) -> bool {
    match topic.as_object_mut() {
        Some(object) => {
            object.insert("listed".into(), Value::Bool(true));
            true
        }
        None => false,
    }
}

/// Marks `topic` listed when its project has no other chat of its own. True when the mark is new.
pub fn list_if_only_project_chat(db: &Connection, topics: &dyn ProjectTopics, topic: &mut Value) -> bool {
    let Some(project) = project_of(topic) else { return false };
    if truthy(topic.get("listed")) || truthy(topic.get("subagentOf")) || !can_hold(db, topic) {
        return false;
    }
    let held_by_another = topics
        .topic_ids_in_project(project)
        .into_iter()
        .filter(|other| Some(other.as_str()) != id(topic))
        .filter_map(|other| topics.topic_by_id(&other))
        .filter(|other| !truthy(other.get("adoptedBy")) && can_hold(db, other))
        .any(|other| !truthy(other.get("subagentOf")) && truthy(other.get("listed")));
    !held_by_another && mark(topic)
}

/// The chat asked for this project: it stays in the sidebar. True when the mark is new.
pub fn list_for_project_gesture(db: &Connection, topic: &mut Value) -> bool {
    if project_of(topic).is_none() || truthy(topic.get("listed")) || !can_hold(db, topic) {
        return false;
    }
    mark(topic)
}
