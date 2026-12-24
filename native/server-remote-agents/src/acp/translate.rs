//! From an ACP `session/update` to what the chat can draw. Pure.
//!
//!  * The name of a tool call is its `title`; the `kind` travels in the args,
//!    where the UI takes it for the icon.
//!  * A plan is state, not text: the whole list every time.

use std::collections::HashSet;

use serde::Serialize;
use serde_json::{json, Map, Number, Value};

use super::js;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineCommand {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub argument_hint: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum Translated {
    Text { text: String },
    Thinking { text: String },
    ToolStart {
        tool_call_id: String,
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        args: Option<Value>,
    },
    ToolArgs { tool_call_id: String, args: Value },
    ToolUpdate { tool_call_id: String, partial_result: String },
    ToolResult { tool_call_id: String, result: String, is_error: bool },
    Context {
        tokens: Number,
        #[serde(skip_serializing_if = "Option::is_none")]
        window_tokens: Option<Number>,
    },
    /// `[{"content", "status"}]`.
    Plan { steps: Value },
    Commands { commands: Vec<EngineCommand> },
}

/// The tool calls already announced: ACP lets an agent update a call it never
/// announced, or announce one twice.
#[derive(Default)]
pub struct TranslateState {
    announced: HashSet<String>,
}

/// No event is a legitimate outcome: "not understood" and "nothing to show" are the same.
pub fn translate_session_update(update: &Value, state: &mut TranslateState) -> Vec<Translated> {
    match js::text(update, "sessionUpdate") {
        "agent_message_chunk" => {
            let text = chunk_text(update);
            if text.is_empty() { vec![] } else { vec![Translated::Text { text }] }
        }
        "agent_thought_chunk" => {
            let text = chunk_text(update);
            if text.is_empty() { vec![] } else { vec![Translated::Thinking { text }] }
        }
        "tool_call" | "tool_call_update" => tool_call(update, state),
        "usage_update" => match amount(update, "used") {
            Some(tokens) => {
                let window_tokens = amount(update, "size").filter(|n| n.as_f64() != Some(0.0));
                vec![Translated::Context { tokens, window_tokens }]
            }
            None => vec![],
        },
        "plan" => match update.get("entries").and_then(Value::as_array) {
            // An emptied plan is a fact, and the listener clears its list on it.
            Some(entries) => vec![Translated::Plan { steps: entries.iter().filter_map(plan_step).collect() }],
            None => vec![],
        },
        "available_commands_update" => {
            let list = update.get("availableCommands").and_then(Value::as_array);
            let commands: Vec<_> = list.into_iter().flatten().filter_map(command).collect();
            if commands.is_empty() { vec![] } else { vec![Translated::Commands { commands }] }
        }
        // `user_message_chunk` is the echo of our own prompt; the rest has no surface here.
        _ => vec![],
    }
}

fn amount(update: &Value, key: &str) -> Option<Number> {
    match update.get(key) {
        Some(Value::Number(n)) if n.as_f64().is_some_and(|f| f >= 0.0) => Some(n.clone()),
        _ => None,
    }
}

fn plan_step(entry: &Value) -> Option<Value> {
    let content = entry.get("content").filter(|c| !c.is_null()).map(js::string).unwrap_or_default();
    let content = js::trim(&content);
    let status = match js::text(entry, "status") {
        status @ ("in_progress" | "completed") => status,
        _ => "pending",
    };
    (!content.is_empty()).then(|| json!({ "content": content, "status": status }))
}

fn command(raw: &Value) -> Option<EngineCommand> {
    let name = js::text(raw, "name");
    let name = name.strip_prefix('/').unwrap_or(name);
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    if !name.starts_with(word) || !name.chars().all(|c| word(c) || c == ':' || c == '-') {
        return None;
    }
    let some = |text: &str| (!text.is_empty()).then(|| text.to_owned());
    Some(EngineCommand {
        name: name.to_owned(),
        description: some(js::text(raw, "description")),
        argument_hint: raw.get("input").and_then(|input| some(js::text(input, "hint"))),
    })
}

fn tool_call(update: &Value, state: &mut TranslateState) -> Vec<Translated> {
    let id = js::text(update, "toolCallId");
    if id.is_empty() {
        return vec![];
    }
    let tool_call_id = id.to_owned();
    let mut out = Vec::new();
    let args = tool_args(update);
    if state.announced.insert(tool_call_id.clone()) {
        out.push(Translated::ToolStart { tool_call_id: tool_call_id.clone(), name: tool_name(update), args });
    } else if let Some(args) = args {
        out.push(Translated::ToolArgs { tool_call_id: tool_call_id.clone(), args });
    }
    let result = tool_output(update);
    match js::text(update, "status") {
        status @ ("completed" | "failed") => {
            out.push(Translated::ToolResult { tool_call_id, result, is_error: status == "failed" })
        }
        _ if !result.is_empty() => out.push(Translated::ToolUpdate { tool_call_id, partial_result: result }),
        _ => {}
    }
    out
}

fn tool_name(update: &Value) -> String {
    ["title", "kind"]
        .iter()
        .map(|key| js::trim(js::text(update, key)))
        .find(|name| !name.is_empty())
        .unwrap_or("tool")
        .to_owned()
}

/// `rawInput`, plus the `kind` and the `locations` it does not already have.
fn tool_args(update: &Value) -> Option<Value> {
    let raw = update.get("rawInput").and_then(Value::as_object);
    let kind = update.get("kind").and_then(Value::as_str);
    let locations = update.get("locations").and_then(Value::as_array);
    if raw.is_none() && kind.is_none_or(str::is_empty) && locations.is_none() {
        return None;
    }
    let mut args: Map<String, Value> = raw.cloned().unwrap_or_default();
    if let Some(kind) = kind.filter(|k| !k.is_empty()) {
        args.entry("kind").or_insert_with(|| kind.into());
    }
    if let Some(locations) = locations.filter(|l| !l.is_empty()) {
        args.entry("locations").or_insert_with(|| locations.clone().into());
    }
    Some(args.into())
}

/// The text of the call's content, or its `rawOutput` when there is none. A diff
/// is written as text: the chat has no surface for a structured one.
fn tool_output(update: &Value) -> String {
    let mut parts = Vec::new();
    for item in update.get("content").and_then(Value::as_array).into_iter().flatten() {
        match js::text(item, "type") {
            "diff" => {
                let lines: Vec<_> = [("--- ", "path"), ("- ", "oldText"), ("+ ", "newText")]
                    .iter()
                    .map(|(mark, key)| (mark, js::text(item, key)))
                    .filter(|(_, text)| !text.is_empty())
                    .map(|(mark, text)| format!("{mark}{text}"))
                    .collect();
                parts.push(lines.join("\n"));
            }
            "terminal" => {
                if let Some(id) = item.get("terminalId").and_then(Value::as_str) {
                    parts.push(format!("[terminal {id}]"));
                }
            }
            _ => {
                let text = content_text(item.get("content").filter(|c| !c.is_null()).unwrap_or(item));
                if !text.is_empty() {
                    parts.push(text);
                }
            }
        }
    }
    if !parts.is_empty() {
        return parts.join("\n");
    }
    match update.get("rawOutput") {
        Some(Value::String(text)) => text.clone(),
        Some(raw @ (Value::Object(_) | Value::Array(_))) => js::stringify(raw),
        _ => String::new(),
    }
}

/// On a chunk `content` is one block, never the list of a tool call.
fn chunk_text(update: &Value) -> String {
    update.get("content").map(content_text).unwrap_or_default()
}

/// The text of a content block, for the kinds that have one.
pub fn content_text(block: &Value) -> String {
    let text = js::text(block, "text");
    if !text.is_empty() {
        return text.to_owned();
    }
    if let Some(resource) = block.get("resource") {
        let text = js::text(resource, "text");
        if !text.is_empty() {
            return text.to_owned();
        }
        if let Some(uri) = resource.get("uri").and_then(Value::as_str) {
            return uri.to_owned();
        }
    }
    if js::text(block, "type") == "resource_link" {
        return js::text(block, "uri").to_owned();
    }
    String::new()
}
