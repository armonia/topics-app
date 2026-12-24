//! Sub-agent (`Task`/`Agent`) sidechain tracker: the CLI prints a sub-agent's
//! events on the parent's stream, marked `parent_tool_use_id`; they are folded
//! into a capped action log on the parent call.

use indexmap::IndexMap;
use serde::Serialize;
use serde_json::Value;

use super::text::{entries, head16, len16, str_of, trim};

const MAX_ACTIONS: usize = 200;
const MAX_SUMMARY_CHARS: usize = 160;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ActionStatus {
    Running,
    Success,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidechainAction {
    pub index: usize,
    pub tool_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<ActionStatus>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidechainState {
    pub parent_tool_use_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sub_agent_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub actions: Vec<SidechainAction>,
    pub full_text: String,
    pub finished: bool,
}

/// The sub-agent tool under both of its names.
pub fn is_sub_agent_tool_name(name: &str) -> bool {
    name == "Task" || name == "Agent"
}

#[derive(Debug, Default)]
pub struct SidechainTracker {
    states: IndexMap<String, SidechainState>,
    child_to_parent: IndexMap<String, String>,
    child_to_action_idx: IndexMap<String, usize>,
}

impl SidechainTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register_parent(&mut self, tool_use_id: &str, input: &Value) {
        if self.states.contains_key(tool_use_id) {
            return;
        }
        self.states.insert(
            tool_use_id.to_owned(),
            SidechainState {
                parent_tool_use_id: tool_use_id.to_owned(),
                sub_agent_type: str_of(input, "subagent_type").map(str::to_owned),
                description: str_of(input, "description").map(str::to_owned),
                actions: Vec::new(),
                full_text: String::new(),
                finished: false,
            },
        );
    }

    /// Back-fills a parent registered early with an empty input, or registers it.
    pub fn update_parent_input(&mut self, tool_use_id: &str, input: &Value) {
        let Some(state) = self.states.get_mut(tool_use_id) else {
            self.register_parent(tool_use_id, input);
            return;
        };
        let fill = |slot: &mut Option<String>, key: &str| {
            if slot.as_deref().is_none_or(str::is_empty) {
                if let Some(value) = str_of(input, key) {
                    *slot = Some(value.to_owned());
                }
            }
        };
        fill(&mut state.sub_agent_type, "subagent_type");
        fill(&mut state.description, "description");
    }

    pub fn has(&self, tool_use_id: &str) -> bool {
        self.states.contains_key(tool_use_id)
    }

    pub fn snapshot(&self, tool_use_id: &str) -> Option<SidechainState> {
        self.states.get(tool_use_id).cloned()
    }

    pub fn record_child_text(&mut self, parent_tool_use_id: &str, text: &str) -> Option<String> {
        let state = self.states.get_mut(parent_tool_use_id)?;
        state.full_text.push_str(text);
        append_action(state, &mut self.child_to_parent, &mut self.child_to_action_idx, "text", Some(truncate(text)), None);
        Some(parent_tool_use_id.to_owned())
    }

    pub fn record_child_tool_use(&mut self, parent_tool_use_id: &str, child_tool_use_id: &str, tool_name: &str, input: &Value) -> Option<String> {
        let state = self.states.get_mut(parent_tool_use_id)?;
        let summary = summarize_tool_input(tool_name, input);
        let idx = append_action(state, &mut self.child_to_parent, &mut self.child_to_action_idx, tool_name, summary, Some(ActionStatus::Running));
        self.child_to_parent.insert(child_tool_use_id.to_owned(), parent_tool_use_id.to_owned());
        self.child_to_action_idx.insert(child_tool_use_id.to_owned(), idx);
        Some(parent_tool_use_id.to_owned())
    }

    pub fn record_child_tool_result(&mut self, child_tool_use_id: &str, result: &str, is_error: bool) -> Option<String> {
        let parent_id = self.child_to_parent.get(child_tool_use_id)?.clone();
        let state = self.states.get_mut(&parent_id)?;
        let action = self.child_to_action_idx.get(child_tool_use_id).and_then(|i| state.actions.get_mut(*i));
        if let Some(action) = action {
            action.status = Some(if is_error { ActionStatus::Error } else { ActionStatus::Success });
            if let Some(summary) = action.summary.as_deref() {
                if !summary.is_empty() && len16(summary) < MAX_SUMMARY_CHARS - 8 && !result.is_empty() {
                    let first = trim(result.split('\n').next().unwrap_or(""));
                    if !first.is_empty() {
                        action.summary = Some(truncate(&format!("{summary} → {first}")));
                    }
                }
            }
        }
        self.child_to_parent.shift_remove(child_tool_use_id);
        self.child_to_action_idx.shift_remove(child_tool_use_id);
        Some(parent_id)
    }

    pub fn finish(&mut self, parent_tool_use_id: &str, final_result: &str) -> Option<SidechainState> {
        let state = self.states.get_mut(parent_tool_use_id)?;
        state.finished = true;
        if !final_result.is_empty() && state.full_text.is_empty() {
            state.full_text = final_result.to_owned();
        }
        self.snapshot(parent_tool_use_id)
    }

    pub fn delete(&mut self, parent_tool_use_id: &str) {
        self.states.shift_remove(parent_tool_use_id);
        let orphans: Vec<String> =
            self.child_to_parent.iter().filter(|(_, p)| *p == parent_tool_use_id).map(|(c, _)| c.clone()).collect();
        for child in orphans {
            self.child_to_parent.shift_remove(&child);
            self.child_to_action_idx.shift_remove(&child);
        }
    }

    pub fn clear(&mut self) {
        self.states.clear();
        self.child_to_parent.clear();
        self.child_to_action_idx.clear();
    }

    /// Parents registered and not finished: what the heartbeat keeps alive.
    pub fn list_pending_parents(&self) -> Vec<String> {
        self.states.iter().filter(|(_, s)| !s.finished).map(|(id, _)| id.clone()).collect()
    }
}

fn append_action(
    state: &mut SidechainState,
    child_to_parent: &mut IndexMap<String, String>,
    child_to_action_idx: &mut IndexMap<String, usize>,
    tool_name: &str,
    summary: Option<String>,
    status: Option<ActionStatus>,
) -> usize {
    if state.actions.len() >= MAX_ACTIONS {
        // The oldest finished row makes room, so calls in flight stay visible.
        let at = state.actions.iter().position(|a| a.status != Some(ActionStatus::Running)).unwrap_or(0);
        state.actions.remove(at);
        for (i, action) in state.actions.iter_mut().enumerate().skip(at) {
            action.index = i;
        }
        for (child, parent) in child_to_parent.iter() {
            if *parent != state.parent_tool_use_id {
                continue;
            }
            let Some(&idx) = child_to_action_idx.get(child) else { continue };
            if idx == at {
                child_to_action_idx.shift_remove(child);
            } else if idx > at {
                child_to_action_idx.insert(child.clone(), idx - 1);
            }
        }
    }
    let index = state.actions.len();
    state.actions.push(SidechainAction {
        index,
        tool_name: tool_name.to_owned(),
        summary: summary.filter(|s| !s.is_empty()),
        status,
    });
    index
}

fn truncate(s: &str) -> String {
    if len16(s) <= MAX_SUMMARY_CHARS {
        return s.to_owned();
    }
    format!("{}…", head16(s, MAX_SUMMARY_CHARS - 1))
}

/// The most informative scalar of a tool input, for the parent's log.
fn summarize_tool_input(tool_name: &str, input: &Value) -> Option<String> {
    const KEYS: [&str; 9] = ["command", "file_path", "filePath", "path", "pattern", "query", "url", "description", "prompt"];
    if !input.is_object() && !input.is_array() {
        return None;
    }
    if let Some(found) = KEYS.iter().find_map(|k| str_of(input, k)) {
        return Some(truncate(found));
    }
    if let Some(todos) = input.get("todos").and_then(Value::as_array) {
        return Some(format!("{} item(s)", todos.len()));
    }
    let first = match input {
        Value::Object(map) => entries(map).into_iter().find_map(|(k, v)| v.as_str().filter(|s| !s.is_empty()).map(|s| format!("{k}={s}"))),
        Value::Array(items) => {
            items.iter().enumerate().find_map(|(k, v)| v.as_str().filter(|s| !s.is_empty()).map(|s| format!("{k}={s}")))
        }
        _ => None,
    };
    if let Some(first) = first {
        return Some(truncate(&first));
    }
    let name = tool_name.to_lowercase();
    if name.starts_with("mcp__") {
        let mut parts = name.split("__").skip(1);
        let server = parts.next().unwrap_or("mcp");
        let tool = parts.next().unwrap_or(tool_name);
        return Some(format!("{server}/{tool}"));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_full_log_drops_the_oldest_finished_row_and_keeps_the_mapping_true() {
        let mut t = SidechainTracker::new();
        t.register_parent("p", &json!({"subagent_type": "a"}));
        t.record_child_tool_use("p", "c0", "Bash", &json!({"command": "x"}));
        for _ in 0..199 {
            t.record_child_text("p", "t");
        }
        t.record_child_tool_use("p", "c1", "Read", &json!({"file_path": "f"}));
        t.record_child_tool_result("c0", "done", false);
        let s = t.snapshot("p").unwrap();
        assert_eq!(s.actions.len(), 200);
        assert_eq!(s.actions[0].summary.as_deref(), Some("x → done"));
        assert_eq!(s.actions[199].index, 199);
        assert_eq!(s.actions[199].tool_name, "Read");
    }
}
