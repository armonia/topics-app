//! `prompt-cache.ts`: the cache breakpoints of a request to the Anthropic API.
//! The prefix order is tools, system, messages: one mark closes each. A
//! one-shot call is never continued, so its messages are left unmarked.

use serde_json::{json, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PromptCacheMode {
    #[default]
    Conversation,
    OneShot,
}

/// Applies the breakpoints to `params` in place. Idempotent: marks that came
/// from outside are removed first.
pub fn apply_prompt_cache(params: &mut Value, mode: PromptCacheMode) {
    strip_marks(params);
    let one_shot = mode == PromptCacheMode::OneShot;
    let mark = json!({ "type": "ephemeral", "ttl": if one_shot { "5m" } else { "1h" } });
    mark_last_tool(params, &mark);
    mark_system(params, &mark);
    if !one_shot {
        mark_last_message(params, &mark);
    }
}

fn set_mark(block: &mut Value, mark: &Value) {
    if let Some(block) = block.as_object_mut() {
        block.insert("cache_control".into(), mark.clone());
    }
}

fn strip_marks(params: &mut Value) {
    let strip = |blocks: Option<&mut Value>| {
        for block in blocks.and_then(Value::as_array_mut).into_iter().flatten() {
            if let Some(block) = block.as_object_mut() {
                block.shift_remove("cache_control");
            }
        }
    };
    strip(params.get_mut("tools"));
    strip(params.get_mut("system"));
    for message in params.get_mut("messages").and_then(Value::as_array_mut).into_iter().flatten() {
        strip(message.get_mut("content"));
    }
}

/// The last loaded tool: the API refuses a mark on a deferred one.
fn mark_last_tool(params: &mut Value, mark: &Value) {
    let loaded = params
        .get_mut("tools")
        .and_then(Value::as_array_mut)
        .and_then(|tools| tools.iter_mut().rfind(|t| t.is_object() && t["defer_loading"] != Value::Bool(true)));
    if let Some(tool) = loaded {
        set_mark(tool, mark);
    }
}

/// A string cannot carry a mark: it becomes a text block.
fn mark_content(content: &mut Value, mark: &Value) {
    match content {
        Value::String(text) if !text.is_empty() => {
            *content = json!([{ "type": "text", "text": text, "cache_control": mark }]);
        }
        Value::Array(blocks) => {
            if let Some(last) = blocks.last_mut() {
                set_mark(last, mark);
            }
        }
        _ => {}
    }
}

fn mark_system(params: &mut Value, mark: &Value) {
    if let Some(system) = params.get_mut("system") {
        mark_content(system, mark);
    }
}

fn mark_last_message(params: &mut Value, mark: &Value) {
    let last = params.get_mut("messages").and_then(Value::as_array_mut).and_then(|m| m.last_mut());
    if let Some(content) = last.and_then(|m| m.get_mut("content")) {
        mark_content(content, mark);
    }
}
