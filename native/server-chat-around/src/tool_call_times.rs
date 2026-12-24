//! A tool call's times are given once: the first `startedAt` and the first
//! `endedAt` win over any later announcement of the same id
//! (`server/lib/tool-call-times.ts`).

use std::collections::HashMap;

use serde_json::{Map, Value};

use crate::tool_output_store::text::parse_js;

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct ToolTimes {
    pub started_at: Option<f64>,
    pub ended_at: Option<f64>,
}

/// `incoming` with the times `existing` already had.
pub fn keep_first_times(existing: Option<&Value>, mut incoming: Value) -> Value {
    let (Some(existing), Some(call)) = (existing, incoming.as_object_mut()) else { return incoming };
    for key in ["startedAt", "endedAt"] {
        if let Some(first) = existing.get(key).filter(|v| !v.is_null()) {
            if call.get(key) != Some(first) {
                call.insert(key.to_string(), first.clone());
            }
        }
    }
    incoming
}

/// The two times, each from the first source that has it as a number.
pub fn first_times(sources: &[Option<ToolTimes>]) -> ToolTimes {
    ToolTimes {
        started_at: sources.iter().flatten().find_map(|s| s.started_at),
        ended_at: sources.iter().flatten().find_map(|s| s.ended_at),
    }
}

/// The times of every tool call a row already holds, from its raw `blocks` and `tool_calls` columns.
pub fn tool_times_of_row(blocks_json: Option<&str>, tool_calls_json: Option<&str>) -> HashMap<String, ToolTimes> {
    let mut out: HashMap<String, ToolTimes> = HashMap::new();
    let mut add = |call: Option<&Value>| {
        let Some(call) = call.and_then(Value::as_object) else { return };
        let Some(id) = call.get("id").and_then(Value::as_str) else { return };
        let times = times_of(call);
        let known = out.get(id).copied();
        out.insert(id.to_string(), first_times(&[known, Some(times)]));
    };
    for block in array_of(blocks_json) {
        if block.get("kind").and_then(Value::as_str) == Some("tool") {
            add(block.get("toolCall"));
        }
    }
    for call in array_of(tool_calls_json) {
        add(Some(&call));
    }
    out
}

fn times_of(call: &Map<String, Value>) -> ToolTimes {
    ToolTimes { started_at: call.get("startedAt").and_then(Value::as_f64), ended_at: call.get("endedAt").and_then(Value::as_f64) }
}

fn array_of(json: Option<&str>) -> Vec<Value> {
    match json.filter(|j| !j.is_empty()).and_then(|j| parse_js(j).ok()) {
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    }
}
