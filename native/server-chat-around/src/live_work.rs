//! The strip under a chat (`server/routes/live-work.ts`): gathers children and
//! commands with the line each row shows. Which of them are still work is
//! decided by `liveWorkRows`, behind the port.

use std::collections::HashMap;

use serde_json::{json, Map, Value};

use crate::command_routing::{js_trim, utf16_head};
use crate::ports::{truthy, LiveWorkHost};

/// A tool as one line: `Bash: npm test`.
fn tool_line(host: &impl LiveWorkHost, name: &str, input: &Value) -> String {
    let what = host.summarize_tool_input(name, input);
    if what.is_empty() { name.to_string() } else { format!("{name}: {what}") }
}

/// The last line of a text that is not blank, cut to one row's worth.
fn last_line(text: &str) -> String {
    let line = text.split('\n').map(js_trim).rfind(|l| !l.is_empty()).unwrap_or_default();
    if line.encode_utf16().count() > 200 {
        format!("{}…", utf16_head(line, 199))
    } else {
        line.to_string()
    }
}

/// What a native child's chat shows last. Any failure is an empty preview.
fn last_activity(host: &impl LiveWorkHost, session_key: Option<&str>) -> String {
    let Some(key) = session_key.filter(|k| !k.is_empty()) else { return String::new() };
    let activity = || -> Option<String> {
        let messages = host.lean_messages(key).ok()?;
        let mut last = messages.into_iter().rev().find(|m| m["role"] == "assistant")?;
        host.hydrate_message(&mut last).ok()?;
        let call = last["toolCalls"].as_array().and_then(|calls| calls.last()).filter(|c| truthy(c));
        let line = |c: &Value| tool_line(host, c["name"].as_str().unwrap_or_default(), &c["args"]);
        if let Some(call) = call {
            if truthy(&last["partial"]) || js_trim(last["content"].as_str()?).is_empty() {
                return Some(line(call));
            }
        }
        let text = last_line(last["content"].as_str()?);
        Some(if !text.is_empty() { text } else { call.map(line).unwrap_or_default() })
    };
    activity().unwrap_or_default()
}

/// The named keys of `row` that it has, in this order.
fn pick(row: &Value, keys: &[&str]) -> Map<String, Value> {
    keys.iter().filter_map(|k| Some(((*k).to_string(), row.get(*k)?.clone()))).collect()
}

pub fn live_work_of(topic_id: &str, parent_key: &str, host: &impl LiveWorkHost) -> Value {
    let cli: Vec<Value> = host
        .live_cli_children(parent_key)
        .into_iter()
        .map(|child| {
            let mut row = child.as_object().cloned().unwrap_or_default();
            let tool = row.shift_remove("tool").filter(truthy);
            let preview = tool.map(|t| tool_line(host, t["name"].as_str().unwrap_or_default(), &t["input"])).unwrap_or_default();
            row.insert("preview".into(), preview.into());
            Value::Object(row)
        })
        .collect();
    let native: Vec<Value> = host
        .running_subagents(Some(parent_key))
        .into_iter()
        .filter(|r| r["runtime"] == "topics")
        .map(|r| {
            let id = r["id"].as_str().unwrap_or_default().to_string();
            let mut row = pick(&r, &["id", "name", "createdAt", "sessionKey"]);
            let phase = host.child_phase(&id);
            row.insert("phase".into(), phase.clone().into());
            let unreported = host.child_phase(&id).is_none() && host.has_unreported_turn(&id);
            row.insert("unreportedTurn".into(), unreported.into());
            row.insert("preview".into(), last_activity(host, r["sessionKey"].as_str()).into());
            Value::Object(row)
        })
        .collect();
    // An ended row says "finished": its last line is not read.
    let ended: Vec<Value> = host
        .ended_subagents(parent_key)
        .into_iter()
        .map(|r| {
            let mut row = pick(&r, &["id", "name", "createdAt"]);
            row.insert("runtime".into(), if r["runtime"] == "topics" { "topics" } else { "cli" }.into());
            row.extend(pick(&r, &["sessionKey", "endedAt", "reportedAt"]));
            row.insert("preview".into(), "".into());
            Value::Object(row)
        })
        .collect();
    let commands = host.live_commands(topic_id);
    let gathered = json!({ "cli": cli, "native": native, "ended": ended, "commands": commands });
    let rows = host.live_work_rows(gathered);
    json!({ "rows": with_weight(rows, host) })
}

/// Each agent row with what it weighs and how long a child of its kind takes.
fn with_weight(rows: Vec<Value>, host: &impl LiveWorkHost) -> Vec<Value> {
    let mut estimates: HashMap<String, Option<Value>> = HashMap::new();
    rows.into_iter()
        .map(|mut row| {
            if row["kind"] != "agent" {
                return row;
            }
            let Some(child) = host.subagent(row["id"].as_str().unwrap_or_default()) else { return row };
            let runtime = child["runtime"].as_str().unwrap_or_default().to_string();
            let weight = if runtime == "topics" { host.native_child_weight(&child) } else { host.cli_child_weight(&child) };
            let estimate = if row["state"] == "ended" {
                None
            } else {
                estimates.entry(runtime.clone()).or_insert_with(|| host.child_estimate(&runtime)).clone()
            };
            if let Some(fields) = row.as_object_mut() {
                if let Some(weight) = weight.filter(truthy) {
                    fields.insert("weight".into(), weight);
                }
                if let Some(estimate) = estimate.filter(truthy) {
                    if let Some(departure) = estimate.get("departureMs") {
                        fields.insert("estimateMs".into(), departure.clone());
                    }
                    fields.insert("estimateHistoryMs".into(), estimate["historyMs"].as_array().cloned().unwrap_or_default().into());
                }
            }
            row
        })
        .collect()
}

/// The agent rows of every chat that has a sub-agent running, each with its chat's id.
pub fn live_children_of(host: &impl LiveWorkHost) -> Value {
    let mut parents: Vec<String> = Vec::new();
    for row in host.running_subagents(None) {
        if let Some(key) = row["parentSessionKey"].as_str() {
            if !parents.iter().any(|p| p == key) {
                parents.push(key.to_string());
            }
        }
    }
    let mut agents = Vec::new();
    for key in parents {
        // A child of a child (its parent is a terminal): no chat to name.
        let Some(topic) = host.topic_by_session_key(&key) else { continue };
        let topic_id = topic["id"].as_str().unwrap_or_default().to_string();
        let work = live_work_of(&topic_id, topic["sessionKey"].as_str().unwrap_or_default(), host);
        for mut row in work["rows"].as_array().cloned().unwrap_or_default() {
            if row["kind"] == "agent" {
                if let Some(fields) = row.as_object_mut() {
                    fields.insert("parentTopicId".into(), topic["id"].clone());
                }
                agents.push(row);
            }
        }
    }
    json!({ "agents": agents })
}
