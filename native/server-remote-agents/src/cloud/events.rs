//! Translates the events of a cloud session into the chat's [`Event`]s: no
//! network and no clock. A block with a shape nobody knows is skipped.

use std::collections::HashSet;

use serde_json::{json, Value};

use super::js;
use crate::provider::{Event, EventSink};

#[derive(Clone, Debug, Default)]
pub struct TurnState {
    pub text: String,
    /// `tool_use` already announced, not repeated if the page comes back.
    pub tools: HashSet<String>,
    /// `control_request` already forwarded.
    pub asked: HashSet<String>,
    pub delivered_branch: Option<String>,
    pub delivered_url: Option<String>,
    pub done: bool,
}

/// A permission asked by the session; the answer goes through `respond_permission`.
#[derive(Clone, Debug, PartialEq)]
pub struct PermissionAsk {
    pub request_id: String,
    pub tool_name: String,
    pub input: Option<Value>,
}

pub(crate) fn text<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

/// `ev.message.content`, when there is one.
pub(crate) fn content(ev: &Value) -> Option<&Value> {
    ev.get("message").and_then(|m| m.get("content"))
}

pub(crate) fn blocks(ev: &Value) -> &[Value] {
    content(ev).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// The same stream carries `control_request`s that ask nothing: our own
/// `interrupt` and the archive's `end_session`.
pub fn is_permission_ask(ev: &Value) -> bool {
    if text(ev, "type") != Some("control_request") || text(ev, "request_id").is_none() {
        return false;
    }
    let request = ev.get("request");
    match request.and_then(|r| r.get("subtype")) {
        Some(subtype) => subtype.as_str() == Some("can_use_tool"),
        None => request.is_some_and(|r| text(r, "tool_name").is_some()),
    }
}

/// Applies one event to the turn. Returns the permission it asks for, if any.
pub fn apply_event(ev: &Value, st: &mut TurnState, sink: &dyn EventSink) -> Option<PermissionAsk> {
    match text(ev, "type")? {
        // Events of a subagent carry `parent_tool_use_id`: they are not the turn's text.
        "assistant" if !js::truthy(ev.get("parent_tool_use_id")) => {
            for block in blocks(ev) {
                match text(block, "type") {
                    Some("text") => {
                        let Some(said) = text(block, "text") else { continue };
                        let delta = format!("{}{said}", if st.text.is_empty() { "" } else { "\n\n" });
                        st.text.push_str(&delta);
                        sink.emit(Event::TextDelta { text: delta, full_text: st.text.clone() });
                    }
                    Some("thinking") => {
                        let Some(thought) = text(block, "thinking") else { continue };
                        sink.emit(Event::ThinkingDelta { text: thought.into() });
                    }
                    Some("tool_use") => {
                        let Some(id) = text(block, "id") else { continue };
                        if st.tools.insert(id.into()) {
                            sink.emit(Event::ToolStart {
                                tool_call_id: id.into(),
                                name: js::string_or(block.get("name"), "tool"),
                                args: Some(block.get("input").filter(|i| !i.is_null()).cloned().unwrap_or_else(|| json!({}))),
                            });
                        }
                    }
                    _ => {}
                }
            }
            None
        }
        "user" if !js::truthy(ev.get("parent_tool_use_id")) => {
            for block in blocks(ev) {
                let (Some("tool_result"), Some(id)) = (text(block, "type"), text(block, "tool_use_id")) else { continue };
                let result = match block.get("content") {
                    Some(Value::String(s)) => s.clone(),
                    Some(Value::Array(parts)) => parts.iter().filter_map(|p| p.as_object()?.get("text")).map(|t| js::string(Some(t))).collect(),
                    _ => String::new(),
                };
                sink.emit(Event::ToolResult {
                    tool_call_id: id.into(),
                    result,
                    is_error: Some(block.get("is_error") == Some(&Value::Bool(true))),
                });
            }
            None
        }
        "control_request" => {
            let id = text(ev, "request_id").filter(|id| !id.is_empty())?;
            if st.asked.contains(id) || !is_permission_ask(ev) {
                return None;
            }
            st.asked.insert(id.into());
            let request = ev.get("request");
            Some(PermissionAsk {
                request_id: id.into(),
                tool_name: js::string_or(request.and_then(|r| r.get("tool_name")), "tool"),
                input: request.and_then(|r| r.get("input")).cloned(),
            })
        }
        "system" => {
            if text(ev, "subtype") == Some("code_change_published") {
                if let Some(branch) = text(ev, "branch") {
                    st.delivered_branch = Some(branch.into());
                    if let Some(url) = text(ev, "url") {
                        st.delivered_url = Some(url.into());
                    }
                }
            }
            None
        }
        "result" => {
            if st.done {
                return None;
            }
            st.done = true;
            if text(ev, "subtype") == Some("success") {
                let mut message = serde_json::Map::new();
                message.insert("result".into(), text(ev, "result").unwrap_or(&st.text).into());
                for (key, from) in [("durationMs", "duration_ms"), ("costUsd", "total_cost_usd")] {
                    if let Some(n) = ev.get(from).filter(|n| n.is_number()) {
                        message.insert(key.into(), n.clone());
                    }
                }
                message.insert("raw".into(), ev.clone());
                sink.emit(Event::Done { message: Some(message.into()) });
            } else {
                sink.emit(Event::Error { error: format!("sessione cloud: turno finito con {}", js::string_or(ev.get("subtype"), "errore")) });
            }
            None
        }
        _ => None,
    }
}
