//! The roster of the windows that declared themselves: `buildPresenceSnapshot`
//! of `server/presence.ts`.

use std::collections::{HashMap, HashSet};

use serde_json::{json, Map, Value};

#[derive(Debug, Clone, PartialEq)]
pub struct Tab {
    pub id: String,
    pub kind: String,
    pub title: Option<String>,
}

/// The presence facts of one socket.
#[derive(Debug, Clone, PartialEq)]
pub struct Window {
    pub window_id: String,
    pub label: Option<String>,
    pub detached: Option<bool>,
    pub space_id: Option<String>,
    pub topic_ids: Vec<String>,
    /// The chats with a box in the layout; a client that does not say leaves every tab as shown.
    pub shown_topic_ids: Option<Vec<String>>,
    pub focused_topic_id: Option<String>,
    pub tabs: Option<Vec<Tab>>,
}

/// The entry, with the keys in Bun's order and the absent ones left out.
fn entry(client_id: &str, window: &Window) -> Value {
    let mut out = Map::new();
    out.insert("windowId".into(), window.window_id.clone().into());
    out.insert("clientId".into(), client_id.into());
    if let Some(label) = &window.label {
        out.insert("windowLabel".into(), label.clone().into());
    }
    if let Some(detached) = window.detached {
        out.insert("detached".into(), detached.into());
    }
    if let Some(space) = &window.space_id {
        out.insert("spaceId".into(), space.clone().into());
    }
    out.insert("topicIds".into(), window.topic_ids.clone().into());
    if let Some(topic) = &window.focused_topic_id {
        out.insert("focusedTopicId".into(), topic.clone().into());
    }
    if let Some(tabs) = &window.tabs {
        let tabs = tabs.iter().map(|tab| {
            let mut one = json!({ "id": tab.id, "type": tab.kind });
            if let Some(title) = &tab.title {
                one["title"] = title.clone().into();
            }
            one
        });
        out.insert("tabs".into(), tabs.collect());
    }
    Value::Object(out)
}

/// `presence:windows`, from the open sockets in the order they connected.
pub fn frame<'a>(sockets: impl Iterator<Item = (&'a str, &'a Window)>) -> Value {
    let mut seen = HashSet::new();
    let windows: Vec<(&str, &Window)> = sockets
        .filter(|(_, window)| !window.window_id.is_empty() && seen.insert(window.window_id.as_str()))
        .collect();
    // One entry per non-empty label, the last one: a reload replaces itself.
    let label = |window: &'a Window| window.label.as_deref().filter(|l| !l.is_empty());
    let last: HashMap<&str, usize> = windows.iter().enumerate().filter_map(|(i, (_, w))| Some((label(w)?, i))).collect();
    let kept = windows.iter().enumerate().filter(|(i, (_, w))| label(w).is_none_or(|l| last.get(l) == Some(i)));
    json!({ "type": "presence:windows", "windows": kept.map(|(_, (id, w))| entry(id, w)).collect::<Vec<_>>() })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn window(id: &str, label: Option<&str>) -> Window {
        Window { window_id: id.into(), label: label.map(Into::into), detached: None, space_id: None, topic_ids: vec![], shown_topic_ids: None, focused_topic_id: None, tabs: None }
    }

    fn ids(sockets: &[(&str, Window)]) -> Vec<String> {
        let frame = frame(sockets.iter().map(|(id, w)| (*id, w)));
        frame["windows"].as_array().unwrap().iter().map(|w| w["clientId"].as_str().unwrap().to_string()).collect()
    }

    /// @covers PRESENCE-12
    #[test]
    fn first_socket_wins_a_window_and_last_window_wins_a_label() {
        let sockets = [
            ("a", window("w1", Some("main"))),
            ("b", window("w1", Some("main"))),
            ("c", window("w2", None)),
            ("d", window("w3", Some("main"))),
            ("e", window("", None)),
            ("f", window("w4", Some(""))),
        ];
        assert_eq!(ids(&sockets), ["c", "d", "f"]);
    }

    #[test]
    fn absent_fields_are_absent() {
        let sockets = [("a", window("w1", None))];
        let text = frame(sockets.iter().map(|(id, w)| (*id, w))).to_string();
        assert_eq!(text, r#"{"type":"presence:windows","windows":[{"windowId":"w1","clientId":"a","topicIds":[]}]}"#);
    }
}
