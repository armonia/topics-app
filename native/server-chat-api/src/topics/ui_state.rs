//! `server/routes/topics-ui-state.ts`.

use serde_json::Value;
use topics_server_core::pane_marks;

use super::js;
use crate::ports::TopicsPorts;

/// Mirror of the client's `TOMBSTONES_MAX`.
const TOMBSTONES_MAX: usize = 500;

/// Removes every reference to a topic from one ui_state record. True when
/// something changed. `now` stamps the close markers.
pub fn remove_topic_from_ui_state_value(parsed: &mut Value, topic_id: &str, now: i64) -> bool {
    let Value::Object(record) = parsed else { return false };
    let mut changed = false;
    let is_topic = |v: &Value| v.as_str() == Some(topic_id);

    // Shape A: project and legacy tab-identity records.
    if let Some(Value::Array(ids)) = record.get_mut("openChatTopicIds") {
        let before = ids.len();
        ids.retain(|id| !is_topic(id));
        changed |= ids.len() != before;
    }
    if record.get("activeChatTopicId").is_some_and(is_topic) {
        record.shift_remove("activeChatTopicId");
        changed = true;
    }

    // The chat's own in-app browser tab carries no topicId.
    let browser_pane = format!("browser:{topic_id}");
    if let Some(Value::Array(panes)) = record.get_mut("nonChatPanes") {
        let before = panes.len();
        panes.retain(|p| p.get("id").and_then(Value::as_str) != Some(browser_pane.as_str()));
        changed |= panes.len() != before;
    }

    // Shape B: the pane-store-v2 snapshot. `None` is JavaScript's `undefined`.
    let mut removed: Vec<Option<Value>> = Vec::new();
    fn add(removed: &mut Vec<Option<Value>>, id: Option<Value>) {
        if !removed.contains(&id) {
            removed.push(id);
        }
    }
    if let Some(Value::Object(panes)) = record.get_mut("panes") {
        let gone: Vec<String> = js::keys(panes)
            .into_iter()
            .filter(|pid| pid == topic_id || *pid == browser_pane || panes.get(pid).and_then(|p| p.get("topicId")).is_some_and(is_topic))
            .collect();
        for pid in gone {
            panes.shift_remove(&pid);
            add(&mut removed, Some(Value::String(pid)));
            changed = true;
        }
    }
    let has = |removed: &[Option<Value>], v: Option<&Value>| removed.iter().any(|r| r.as_ref() == v);
    if let Some(Value::Object(groups)) = record.get_mut("groups") {
        for group in groups.values_mut() {
            let Value::Object(group) = group else { continue };
            if let Some(Value::Array(ids)) = group.get_mut("paneIds") {
                let before = ids.len();
                ids.retain(|id| !is_topic(id) && !has(&removed, Some(id)));
                changed |= ids.len() != before;
            }
            if has(&removed, group.get("activePaneId")) {
                group.shift_remove("activePaneId");
                changed = true;
            }
        }
    }
    // The undo record stays; its pane id is stamped as closed.
    if let Some(Value::Array(stack)) = record.get("closedStack") {
        for rec in stack {
            let Some(pane) = rec.get("pane").filter(|p| js::truthy(p)) else { continue };
            if pane.get("id").is_some_and(is_topic) || pane.get("topicId").is_some_and(is_topic) {
                add(&mut removed, pane.get("id").cloned());
            }
        }
    }

    if !removed.is_empty() {
        for pid in &removed {
            let key = pid.as_ref().map(js::to_string).unwrap_or_else(|| "undefined".into());
            pane_marks::mark_closed(record, &key, now);
        }
        let mut evicted = Vec::new();
        if let Some(Value::Object(tombstones)) = record.get("tombstones") {
            // Keep the newest ids only.
            let mut ids = js::keys(tombstones);
            if ids.len() > TOMBSTONES_MAX {
                let stamp = |id: &String| match tombstones.get(id) {
                    Some(Value::String(s)) => s.trim().parse::<f64>().unwrap_or(0.0),
                    Some(v) => v.as_f64().unwrap_or(0.0),
                    None => 0.0,
                };
                ids.sort_by(|a, b| stamp(b).partial_cmp(&stamp(a)).unwrap_or(std::cmp::Ordering::Equal));
                evicted = ids.split_off(TOMBSTONES_MAX);
            }
        }
        for id in &evicted {
            pane_marks::retract_close(record, id);
        }
        changed = true;
    }
    changed
}

/// The inverse of the stamping above: retracts a topic's close markers.
pub fn retract_topic_tombstone_from_ui_state_value(parsed: &mut Value, topic_id: &str) -> bool {
    let Some(record) = parsed.as_object_mut() else { return false };
    let Some(Value::Object(tombstones)) = record.get("tombstones") else { return false };
    let suffix = format!(":{topic_id}");
    let gone: Vec<String> = tombstones.keys().filter(|key| *key == topic_id || key.ends_with(&suffix)).cloned().collect();
    for key in &gone {
        pane_marks::retract_close(record, key);
    }
    !gone.is_empty()
}

/// Drops the pin of a project from the sidebar state.
pub fn remove_project_pin_from_ui_state_value(parsed: &mut Value, project_path: &str) -> bool {
    let key = format!("project:{project_path}");
    let Some(Value::Array(pinned)) = parsed.get_mut("pinnedItems") else { return false };
    let before = pinned.len();
    pinned.retain(|id| id.as_str() != Some(key.as_str()));
    pinned.len() != before
}

/// Applies `mutate` to every ui_state record; the owner of the table persists
/// the changed ones in one transaction, then they are broadcast.
pub(super) fn mutate_all(ports: &dyn TopicsPorts, mutate: &mut dyn FnMut(&str, &mut Value) -> bool) -> Result<(), String> {
    let written = ports.rewrite_ui_state(&mut |key, raw| {
        let mut parsed: Value = serde_json::from_str(raw).ok()?;
        mutate(key, &mut parsed).then(|| js::restringify(&parsed))
    })?;
    for row in written {
        let value: Value = serde_json::from_str(&row.value).unwrap_or(Value::Null);
        ports.broadcast(serde_json::json!({
            "type": "ui-state:updated", "key": row.key, "value": value,
            "payload_version": 2, "server_seq": row.server_seq,
        }));
    }
    Ok(())
}

/// Archive and delete: strip the topic from every record and tombstone it.
pub fn purge_topic_from_ui_state(ports: &dyn TopicsPorts, topic_id: &str) -> Result<(), String> {
    ports.purge_topic_browser_state(topic_id);
    mutate_all(ports, &mut |_, v| remove_topic_from_ui_state_value(v, topic_id, ports.now_ms()))
}

pub fn unpin_project_from_ui_state(ports: &dyn TopicsPorts, project_path: &str) -> Result<(), String> {
    mutate_all(ports, &mut |_, v| remove_project_pin_from_ui_state_value(v, project_path))
}

/// Unarchive: best effort, a failure must not fail the unarchive.
pub fn restore_topic_in_ui_state(ports: &dyn TopicsPorts, topic_id: &str) {
    let _ = mutate_all(ports, &mut |_, v| retract_topic_tombstone_from_ui_state_value(v, topic_id));
}
