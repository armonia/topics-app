//! `server/lib/permission-paint.ts`: on which row the permission panel goes, and
//! whether it is there already.

use serde_json::Value;

/// The two columns of the session's last row, already decoded.
#[derive(Debug, Default, Clone)]
pub struct PaintRow {
    pub tool_calls: Option<String>,
    pub blocks: Option<String>,
}

#[derive(Debug, PartialEq)]
pub struct PaintDecision {
    pub target_id: String,
    pub alias_to: Option<String>,
    pub already_painted: bool,
}

fn block_call(block: &Value) -> Option<&Value> {
    if block["kind"] == "tool" { block.get("toolCall").filter(|c| !c.is_null()) } else { None }
}

fn find_painted(raw: Option<&str>, target: &str, pick: fn(&Value) -> Option<&Value>) -> Option<Value> {
    let parsed: Value = serde_json::from_str(raw.filter(|r| !r.is_empty())?).ok()?;
    parsed.as_array()?.iter().filter_map(pick).find(|c| c["id"] == target).cloned()
}

fn call_itself(call: &Value) -> Option<&Value> {
    Some(call)
}

/// In doubt it repaints: one panel too many is seen, one too few is not.
pub fn decide_permission_paint(row: Option<&PaintRow>, tool_use_id: &str, tool_name: &str) -> PaintDecision {
    let mut decision = PaintDecision { target_id: tool_use_id.to_string(), alias_to: None, already_painted: false };
    let calls: Vec<Value> = match row.and_then(|r| r.tool_calls.as_deref()).filter(|c| !c.is_empty()) {
        None => Vec::new(),
        Some(text) => match serde_json::from_str::<Value>(text) {
            Ok(Value::Array(calls)) => calls,
            // `null.some` and a shape that is not a list both throw in TypeScript.
            _ => return decision,
        },
    };
    if !calls.iter().any(|c| c["id"] == tool_use_id) {
        let by_name = calls.iter().rev().find(|c| c["name"] == tool_name && (c["status"] == "running" || c["status"] == "pending"));
        if let Some(id) = by_name.and_then(|c| c["id"].as_str()).filter(|id| !id.is_empty()) {
            decision.target_id = id.to_string();
            decision.alias_to = Some(id.to_string());
        }
    }
    let shown = find_painted(row.and_then(|r| r.blocks.as_deref()), &decision.target_id, block_call)
        .or_else(|| find_painted(row.and_then(|r| r.tool_calls.as_deref()), &decision.target_id, call_itself));
    decision.already_painted = shown.is_some_and(|c| c["status"] == "awaiting_permission" && truthy(&c["permissionRequest"]));
    decision
}

pub(crate) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// The tool name on the row, what `allow_always` writes as the rule's pattern.
pub fn tool_name_on_row(row: Option<&PaintRow>, tool_call_id: &str) -> Option<String> {
    let found = find_painted(row.and_then(|r| r.blocks.as_deref()), tool_call_id, block_call)
        .or_else(|| find_painted(row.and_then(|r| r.tool_calls.as_deref()), tool_call_id, call_itself))?;
    found["name"].as_str().filter(|n| !n.is_empty()).map(str::to_string)
}
