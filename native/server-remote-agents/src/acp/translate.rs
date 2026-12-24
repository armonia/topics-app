//! From ACP's `session/update` to the events the chat draws (`acp/translate.ts`).

use std::collections::HashSet;

use serde_json::{json, Map, Value};

use crate::provider::Event;

#[derive(Debug, Default)]
pub struct State {
    /// Tool calls already announced.
    announced: HashSet<String>,
}

/// What one update says. `Commands` is not an event of the turn: it goes to the «/» menu.
#[derive(Debug, PartialEq)]
pub enum Translated {
    Event(Event),
    Commands(Vec<Value>),
}

/// `text` as the turn wants it: the provider adds the accumulated one.
pub fn translate(update: &Value, state: &mut State, provider: &str) -> Vec<Translated> {
    let one = |event| vec![Translated::Event(event)];
    match update["sessionUpdate"].as_str() {
        Some("agent_message_chunk") => match content_text(&update["content"]) {
            text if text.is_empty() => vec![],
            text => one(Event::TextDelta { text, full_text: String::new() }),
        },
        Some("agent_thought_chunk") => match content_text(&update["content"]) {
            text if text.is_empty() => vec![],
            text => one(Event::ThinkingDelta { text }),
        },
        Some("tool_call" | "tool_call_update") => tool_call(update, state),
        Some("usage_update") => match finite(&update["used"]) {
            Some(tokens) => one(Event::ContextSize {
                tokens,
                model: Some(provider.to_string()),
                window_tokens: finite(&update["size"]).filter(|s| *s > 0),
            }),
            None => vec![],
        },
        Some("plan") => {
            let Some(entries) = update["entries"].as_array() else { return vec![] };
            let steps: Vec<Value> = entries
                .iter()
                .filter_map(|e| {
                    let content = text_of(&e["content"]);
                    let content = content.trim();
                    let status = e["status"].as_str().filter(|s| matches!(*s, "pending" | "in_progress" | "completed")).unwrap_or("pending");
                    (!content.is_empty()).then(|| json!({"content": content, "status": status}))
                })
                .collect();
            // An emptied plan is a fact too: the whole plan travels every time.
            one(Event::Plan { steps: Value::Array(steps) })
        }
        Some("available_commands_update") => {
            let commands: Vec<Value> = update["availableCommands"].as_array().into_iter().flatten().filter_map(command).collect();
            if commands.is_empty() {
                vec![]
            } else {
                vec![Translated::Commands(commands)]
            }
        }
        _ => vec![],
    }
}

fn command(raw: &Value) -> Option<Value> {
    let name = raw["name"].as_str()?;
    let name = name.strip_prefix('/').unwrap_or(name);
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let valid = name.starts_with(word) && name.chars().all(|c| word(c) || c == ':' || c == '-');
    if !valid {
        return None;
    }
    let mut out = json!({"name": name});
    if let Some(d) = raw["description"].as_str().filter(|d| !d.is_empty()) {
        out["description"] = d.into();
    }
    if let Some(h) = raw["input"]["hint"].as_str().filter(|h| !h.is_empty()) {
        out["argumentHint"] = h.into();
    }
    Some(out)
}

fn tool_call(update: &Value, state: &mut State) -> Vec<Translated> {
    let Some(id) = update["toolCallId"].as_str().filter(|id| !id.is_empty()) else { return vec![] };
    let mut out = Vec::new();
    let args = tool_args(update);
    if state.announced.insert(id.to_string()) {
        out.push(Event::ToolStart { tool_call_id: id.into(), name: tool_name(update), args });
    } else if let Some(args) = args {
        out.push(Event::ToolArgsUpdate { tool_call_id: id.into(), args, update: None });
    }
    let body = tool_output(update);
    match update["status"].as_str() {
        Some(status @ ("completed" | "failed")) => {
            out.push(Event::ToolResult { tool_call_id: id.into(), result: body, is_error: Some(status == "failed") })
        }
        _ if !body.is_empty() => out.push(Event::ToolUpdate { tool_call_id: id.into(), partial_result: body }),
        _ => {}
    }
    out.into_iter().map(Translated::Event).collect()
}

/// The readable `title`, else the `kind`.
fn tool_name(update: &Value) -> String {
    ["title", "kind"]
        .iter()
        .filter_map(|k| update[*k].as_str().map(str::trim).filter(|s| !s.is_empty()))
        .next()
        .unwrap_or("tool")
        .to_string()
}

/// `rawInput`, plus the `kind` (for the icon) and the locations.
fn tool_args(update: &Value) -> Option<Value> {
    let raw = update["rawInput"].as_object().cloned();
    let kind = update["kind"].as_str();
    let locations = update["locations"].as_array();
    if raw.is_none() && kind.is_none() && locations.is_none() {
        return None;
    }
    let mut args: Map<String, Value> = raw.unwrap_or_default();
    if let Some(kind) = kind.filter(|k| !k.is_empty()) {
        args.entry("kind").or_insert_with(|| kind.into());
    }
    if let Some(locations) = locations.filter(|l| !l.is_empty()) {
        args.entry("locations").or_insert_with(|| Value::Array(locations.clone()));
    }
    Some(Value::Object(args))
}

fn tool_output(update: &Value) -> String {
    let mut parts = Vec::new();
    for item in update["content"].as_array().into_iter().flatten().filter(|i| i.is_object()) {
        match item["type"].as_str() {
            Some("diff") => {
                let field = |k: &str, prefix: &str| item[k].as_str().filter(|s| !s.is_empty()).map(|s| format!("{prefix}{s}"));
                let lines: Vec<String> = [field("path", "--- "), field("oldText", "- "), field("newText", "+ ")].into_iter().flatten().collect();
                parts.push(lines.join("\n"));
            }
            Some("terminal") => {
                if let Some(id) = item["terminalId"].as_str() {
                    parts.push(format!("[terminal {id}]"));
                }
            }
            _ => {
                let block = if item["content"].is_null() { item } else { &item["content"] };
                let text = content_text(block);
                if !text.is_empty() {
                    parts.push(text);
                }
            }
        }
    }
    if !parts.is_empty() {
        return parts.join("\n");
    }
    match &update["rawOutput"] {
        Value::String(s) => s.clone(),
        raw @ (Value::Object(_) | Value::Array(_)) => raw.to_string(),
        _ => String::new(),
    }
}

/// The text of a `ContentBlock`, for the kinds that have one.
fn content_text(block: &Value) -> String {
    if let Some(text) = block["text"].as_str().filter(|t| !t.is_empty()) {
        return text.into();
    }
    let resource = &block["resource"];
    if let Some(text) = resource["text"].as_str().filter(|t| !t.is_empty()) {
        return text.into();
    }
    if let Some(uri) = resource["uri"].as_str() {
        return uri.into();
    }
    match (block["type"].as_str(), block["uri"].as_str()) {
        (Some("resource_link"), Some(uri)) => uri.into(),
        _ => String::new(),
    }
}

/// `String(x ?? "")`.
fn text_of(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn finite(value: &Value) -> Option<u64> {
    value.as_f64().filter(|v| v.is_finite() && *v >= 0.0).map(|v| v as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn events(update: Value, state: &mut State) -> Vec<Value> {
        translate(&update, state, "x")
            .into_iter()
            .map(|t| match t {
                Translated::Event(e) => serde_json::to_value(e).unwrap(),
                Translated::Commands(c) => Value::Array(c),
            })
            .collect()
    }

    #[test]
    fn a_tool_is_announced_once_and_a_diff_is_shown_as_text() {
        let mut state = State::default();
        let first = events(json!({"sessionUpdate": "tool_call_update", "toolCallId": "t", "title": " Edit ", "kind": "edit", "status": "in_progress"}), &mut state);
        assert_eq!(first, vec![json!({"type": "toolStart", "toolCallId": "t", "name": "Edit", "args": {"kind": "edit"}})]);
        let second = events(
            json!({"sessionUpdate": "tool_call_update", "toolCallId": "t", "status": "failed", "content": [{"type": "diff", "path": "a", "newText": "b"}]}),
            &mut state,
        );
        assert_eq!(second, vec![json!({"type": "toolResult", "toolCallId": "t", "result": "--- a\n+ b", "isError": true})]);
    }

    #[test]
    fn a_plan_is_whole_and_commands_lose_their_slash() {
        let mut state = State::default();
        assert_eq!(events(json!({"sessionUpdate": "plan", "entries": []}), &mut state), vec![json!({"type": "plan", "steps": []})]);
        assert!(events(json!({"sessionUpdate": "plan"}), &mut state).is_empty());
        let commands = events(json!({"sessionUpdate": "available_commands_update", "availableCommands": [{"name": "/model"}, {"name": "bad name"}]}), &mut state);
        assert_eq!(commands, vec![json!([{"name": "model"}])]);
        assert!(events(json!({"sessionUpdate": "user_message_chunk", "content": {"text": "echo"}}), &mut state).is_empty());
    }
}
