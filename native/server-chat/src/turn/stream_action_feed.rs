//! `lib/stream-action-feed.ts`: what each topic's agent is doing, said as one
//! light `stream:action` frame only when it changes.

use serde_json::{json, Map, Value};

use crate::ports::AgentActions;

#[derive(Default, Clone)]
struct TopicState {
    session_key: String,
    last: Option<String>,
    last_tool: Option<String>,
    last_tool_name: Option<String>,
    tool: Option<String>,
}

fn payload(topic_id: &str, session_key: &str, action: &str, tool: Option<&str>) -> Value {
    let mut out = Map::new();
    out.insert("topicId".into(), json!(topic_id));
    out.insert("sessionKey".into(), json!(session_key));
    out.insert("action".into(), json!(action));
    if let Some(tool) = tool.filter(|t| !t.is_empty()) {
        out.insert("tool".into(), json!(tool));
    }
    Value::Object(out)
}

#[derive(Default)]
pub struct StreamActionFeed {
    /// In the order the topics were first told.
    topics: Vec<(String, TopicState)>,
}

impl StreamActionFeed {
    /// Feed every frame the server sends; `Some` is the payload to broadcast.
    pub fn observe(&mut self, frame: &Value, actions: &dyn AgentActions) -> Option<Value> {
        let text = |name: &str| frame.get(name).and_then(Value::as_str).filter(|s| !s.is_empty());
        let kind = text("type")?;
        if !kind.starts_with("stream:") || kind == "stream:action" {
            return None;
        }
        let session_key = text("sessionKey")?;
        let Some(topic_id) = text("topicId") else {
            // A topic that no longer resolves: its end closes the entry by session.
            let closing = actions.stream_frame_action(frame, None);
            if matches!(closing.as_deref(), Some("clear" | "error")) {
                self.topics.retain(|(_, state)| state.session_key != session_key);
            }
            return None;
        };
        let at = self.topics.iter().position(|(id, _)| id == topic_id);
        let mut state = at.map(|i| self.topics[i].1.clone()).unwrap_or_default();
        state.session_key = session_key.to_string();
        if let Some(i) = at {
            self.topics[i].1.session_key = state.session_key.clone();
        }
        let action = actions.stream_frame_action(frame, state.last_tool.as_deref())?;
        if action == "clear" {
            self.topics.retain(|(id, _)| id != topic_id);
            return None;
        }
        let mut tool = None;
        if kind == "stream:tool_call" {
            state.last_tool = Some(action.clone());
            let name = frame.pointer("/toolCall/name").and_then(Value::as_str);
            state.last_tool_name = name.filter(|n| actions.is_tool_wait_name(n)).map(str::to_string);
            tool = state.last_tool_name.clone();
        } else if kind == "stream:tool_permission_resolved" {
            tool = state.last_tool_name.clone();
        }
        let changed = state.last.as_deref() != Some(action.as_str()) || tool != state.tool;
        let out = changed.then(|| payload(topic_id, session_key, &action, tool.as_deref()));
        if action == "error" {
            self.topics.retain(|(id, _)| id != topic_id);
        } else {
            state.last = Some(action);
            state.tool = tool;
            match at {
                Some(i) => self.topics[i].1 = state,
                None => self.topics.push((topic_id.to_string(), state)),
            }
        }
        out
    }

    /// What every open turn is doing right now, for a window joining mid-turn.
    pub fn current(&self) -> Vec<Value> {
        self.topics
            .iter()
            .filter_map(|(id, s)| Some(payload(id, &s.session_key, s.last.as_deref()?, s.tool.as_deref())))
            .collect()
    }

    pub fn size(&self) -> usize {
        self.topics.len()
    }
}
