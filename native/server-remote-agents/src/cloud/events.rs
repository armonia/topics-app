//! The events of a cloud session as the events of a turn (`claude-cloud/events.ts`).
//! A pure function over the turn's state.

use std::collections::HashSet;

use serde_json::{json, Value};

use crate::provider::Event;

#[derive(Debug, Default)]
pub struct TurnState {
    pub text: String,
    tools: HashSet<String>,
    asked: HashSet<String>,
    pub delivered_branch: Option<String>,
    pub delivered_url: Option<String>,
    pub done: bool,
}

/// A permission the session asks for.
#[derive(Debug, Clone, PartialEq)]
pub struct Ask {
    pub request_id: String,
    pub tool_name: String,
}

/// The same stream also carries control requests that are not questions (our own
/// `interrupt`, the archive's `end_session`).
fn is_permission_ask(request: &Value) -> bool {
    request["subtype"] == "can_use_tool" || (request["subtype"].is_null() && request["tool_name"].is_string())
}

pub fn apply(event: &Value, state: &mut TurnState, emit: &mut dyn FnMut(Event), ask: &mut Vec<Ask>) {
    let subagent = event["parent_tool_use_id"].as_str().is_some_and(|s| !s.is_empty());
    match event["type"].as_str() {
        Some("assistant") if !subagent => {
            for block in event["message"]["content"].as_array().into_iter().flatten() {
                match (block["type"].as_str(), block["text"].as_str(), block["thinking"].as_str(), block["id"].as_str()) {
                    (Some("text"), Some(text), _, _) => {
                        let delta = format!("{}{text}", if state.text.is_empty() { "" } else { "\n\n" });
                        state.text.push_str(&delta);
                        emit(Event::TextDelta { text: delta, full_text: state.text.clone() });
                    }
                    (Some("thinking"), _, Some(thinking), _) => emit(Event::ThinkingDelta { text: thinking.into() }),
                    (Some("tool_use"), _, _, Some(id)) if state.tools.insert(id.to_string()) => {
                        let name = block["name"].as_str().unwrap_or("tool").to_string();
                        let args = if block["input"].is_null() { json!({}) } else { block["input"].clone() };
                        emit(Event::ToolStart { tool_call_id: id.into(), name, args: Some(args) });
                    }
                    _ => {}
                }
            }
        }
        Some("user") if !subagent => {
            for block in event["message"]["content"].as_array().into_iter().flatten() {
                let Some(id) = block["tool_use_id"].as_str().filter(|_| block["type"] == "tool_result") else { continue };
                let result = match &block["content"] {
                    Value::String(text) => text.clone(),
                    Value::Array(parts) => parts.iter().filter_map(|p| p["text"].as_str()).collect(),
                    _ => String::new(),
                };
                emit(Event::ToolResult { tool_call_id: id.into(), result, is_error: Some(block["is_error"] == true) });
            }
        }
        Some("control_request") => {
            let id = event["request_id"].as_str().unwrap_or("");
            let request = &event["request"];
            if id.is_empty() || !is_permission_ask(request) || !state.asked.insert(id.to_string()) {
                return;
            }
            ask.push(Ask { request_id: id.into(), tool_name: request["tool_name"].as_str().unwrap_or("tool").into() });
        }
        Some("system") => {
            if let (Some("code_change_published"), Some(branch)) = (event["subtype"].as_str(), event["branch"].as_str()) {
                state.delivered_branch = Some(branch.into());
                if let Some(url) = event["url"].as_str() {
                    state.delivered_url = Some(url.into());
                }
            }
        }
        Some("result") if !state.done => {
            state.done = true;
            if event["subtype"] == "success" {
                let mut message = json!({"result": event["result"].as_str().unwrap_or(&state.text)});
                if event["duration_ms"].is_number() {
                    message["durationMs"] = event["duration_ms"].clone();
                }
                if event["total_cost_usd"].is_number() {
                    message["costUsd"] = event["total_cost_usd"].clone();
                }
                message["raw"] = event.clone();
                emit(Event::Done { message: Some(message) });
            } else {
                emit(Event::Error { error: format!("sessione cloud: turno finito con {}", event["subtype"].as_str().unwrap_or("errore")) });
            }
        }
        _ => {}
    }
}

/// Cards and chats run unattended: only the tools that need a person's words are refused.
pub fn decide_permission(tool: &str) -> (bool, Option<&'static str>) {
    if matches!(tool, "AskUserQuestion" | "ExitPlanMode") {
        return (
            false,
            Some("No person is watching this session live: do not wait for an answer, pick the most reasonable option and say it in your final message."),
        );
    }
    (true, None)
}
