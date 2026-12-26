//! `shared/task-tool.ts`: a tool call that is about a card. Following the card
//! from the call is the client's business.

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use serde_json::Value;

use super::js_text::{pattern, trim};

pub const TASK_TOOL_NAMES: [&str; 10] = [
    "create_task", "update_task", "comment_task", "get_task", "review_task", "board_create", "board_status", "board_review",
    "board_comment", "board_land",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskToolCall {
    pub tool: &'static str,
    /// `created`, `moved`, `delivered`, `resent`, `closed`, `landed`, `commented`, `read`, `reviewed`.
    pub action: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

pub fn task_tool_name(name: &str) -> Option<&'static str> {
    let last = trim(trim(name).split("__").last().unwrap_or("")).to_lowercase();
    TASK_TOOL_NAMES.into_iter().find(|t| *t == last)
}

fn filled(v: &Value) -> Option<&str> {
    v.as_str().map(trim).filter(|s| !s.is_empty())
}

fn first<'a>(args: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|k| filled(&args[*k]))
}

pub fn task_id_of(args: &Value, result: Option<&str>) -> Option<String> {
    static NAMED: LazyLock<Regex> = LazyLock::new(|| {
        pattern(r#"(?:(?i-u:created task)|(?-u:\b)(?i-u:id)=|"(?:(?i-u:task_?id)|(?i-u:id))"[{S}]*:[{S}]*")[{S}]*([0-9a-zA-Z][0-9a-zA-Z-]{5,})"#)
    });
    static UUID: LazyLock<Regex> = LazyLock::new(|| pattern("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"));
    if let Some(id) = first(args, &["task_id", "taskId", "id", "card_id", "cardId"]) {
        return Some(id.into());
    }
    let result = result?;
    let named = NAMED.captures(result).and_then(|m| m.get(1));
    named.or_else(|| UUID.find(result)).map(|m| m.as_str().into())
}

fn action_of(tool: &str, args: &Value) -> &'static str {
    match tool {
        "create_task" | "board_create" => "created",
        "comment_task" | "board_comment" => "commented",
        "get_task" | "board_status" => "read",
        "board_land" => "landed",
        "review_task" | "board_review" => {
            let verdict = first(args, &["decision", "action", "verdict"]).unwrap_or("").to_lowercase();
            if ["reject", "resend", "back", "rework", "retry"].iter().any(|w| verdict.contains(w)) {
                "resent"
            } else {
                "reviewed"
            }
        }
        _ => match filled(&args["status"]).unwrap_or("").to_lowercase().as_str() {
            "todo" | "in_progress" => "resent",
            "review" => "delivered",
            "done" => "closed",
            _ => "moved",
        },
    }
}

pub fn task_tool_call(name: &str, args: &Value, result: Option<&str>) -> Option<TaskToolCall> {
    let tool = task_tool_name(name)?;
    let action = action_of(tool, args);
    let reason = if action == "resent" { first(args, &["reason", "comment", "feedback", "note", "message"]) } else { None };
    Some(TaskToolCall { tool, action, task_id: task_id_of(args, result), reason: reason.map(Into::into) })
}
