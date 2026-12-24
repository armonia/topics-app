//! The parsing half of `providers/codex.ts`: usage, errors, the one-shot
//! answer and the routing of the JSONL events of `codex exec --json`.

use std::collections::HashMap;

use serde_json::{Map, Value};

use super::ports::CodexHost;
use super::util::{stringify, trim};
use crate::api::{CompactionMarker, CompactionTrigger, CompletionResult, CompletionUsage, ProviderUsage, StreamEvent, StreamSink, ToolArgs};
use crate::core::procs::random_uuid;

fn count(v: &Value) -> Option<f64> {
    v.as_f64().filter(|n| n.is_finite() && *n >= 0.0)
}

fn first_count(u: &Value, keys: &[&str]) -> Option<f64> {
    keys.iter().find_map(|k| count(&u[*k]))
}

fn usage_of(u: &Value) -> Option<ProviderUsage> {
    let input_tokens = first_count(u, &["input_tokens", "prompt_tokens", "inputTokens"]);
    let output_tokens = first_count(u, &["output_tokens", "completion_tokens", "outputTokens"]);
    if input_tokens.is_none() && output_tokens.is_none() {
        return None;
    }
    Some(ProviderUsage {
        input_tokens,
        output_tokens,
        reasoning_tokens: first_count(u, &["reasoning_output_tokens", "reasoning_tokens", "reasoningTokens"]),
        cache_read: first_count(u, &["cached_input_tokens", "cache_read_input_tokens", "cached_tokens", "cacheRead"]),
        cache_creation: first_count(u, &["cache_creation_input_tokens", "cache_write_input_tokens", "cacheCreation"]),
        cache_creation_1h: None,
    })
}

/// The usage of `turn.completed`, at any of the places CLI versions put it.
pub fn extract_usage(event: &Value) -> Option<ProviderUsage> {
    [&event["usage"], &event["response"]["usage"], &event["item"]["usage"]].into_iter().find_map(usage_of)
}

fn object(v: &Value) -> Option<&Value> {
    (v.is_object() || v.is_array()).then_some(v)
}

/// The live context of a `token_count` event: the last call, never the total.
pub fn extract_context(event: &Value) -> Option<(ProviderUsage, Option<f64>)> {
    let info = object(&event["info"]).or_else(|| object(&event["token_usage_info"])).unwrap_or(event);
    let last = object(&info["last_token_usage"]).or_else(|| object(&info["lastTokenUsage"]))?;
    let usage = usage_of(last)?;
    Some((usage, first_count(info, &["model_context_window", "modelContextWindow"])))
}

fn present(v: &Value) -> Option<&Value> {
    (!v.is_null()).then_some(v)
}

/// The human message of a failure, unwrapping up to two layers of JSON.
pub fn extract_error_message(event: &Value) -> String {
    let error = &event["error"];
    let seed = present(&error["message"]).or_else(|| present(&event["message"])).or_else(|| present(&error["error"]));
    let mut message = match seed {
        None => "Codex error".to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => stringify(other),
    };
    for _ in 0..2 {
        let trimmed = trim(&message);
        if !trimmed.starts_with('{') && !trimmed.starts_with('[') {
            break;
        }
        let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else { break };
        let next = parsed["error"]["message"].as_str().or_else(|| parsed["message"].as_str()).or_else(|| parsed["error"].as_str());
        match next.filter(|n| !n.is_empty()) {
            Some(next) => message = next.to_string(),
            None => break,
        }
    }
    message
}

/// The answer of a one-shot: the last agent message, the usage, the failure. A
/// stdout with no event at all is an older CLI's plain answer.
pub fn parse_oneshot(stdout: &str) -> CompletionResult {
    let mut text: Option<String> = None;
    let (mut prompt, mut output, mut read, mut write) = (0.0, 0.0, 0.0, 0.0);
    let (mut measured, mut error, mut events) = (false, None, 0);
    for line in stdout.split('\n') {
        let trimmed = trim(line);
        if !trimmed.starts_with('{') {
            continue;
        }
        let Ok(event) = serde_json::from_str::<Value>(trimmed) else { continue };
        let Some(kind) = event["type"].as_str() else { continue };
        events += 1;
        let item = &event["item"];
        if kind == "item.completed" && (item["type"] == "agent_message" || item["type"] == "assistant_message") {
            if let Some(said) = item["text"].as_str() {
                text = Some(said.to_string());
            }
        } else if kind == "turn.completed" {
            if let Some(u) = extract_usage(&event) {
                measured = true;
                prompt += u.input_tokens.unwrap_or(0.0);
                output += u.output_tokens.unwrap_or(0.0);
                read += u.cache_read.unwrap_or(0.0);
                write += u.cache_creation.unwrap_or(0.0);
            }
        } else if kind == "turn.failed" || kind == "error" {
            error = Some(extract_error_message(&event));
        }
    }
    if events == 0 {
        return CompletionResult { content: trim(stdout).to_string(), ..Default::default() };
    }
    let usage = measured.then(|| CompletionUsage {
        prompt_tokens: prompt,
        completion_tokens: output,
        cache_read_tokens: Some(f64::min(read, prompt)),
        cache_creation_tokens: Some(f64::min(write, f64::max(0.0, prompt - read))),
        ..Default::default()
    });
    CompletionResult { content: trim(text.as_deref().unwrap_or("")).to_string(), usage, error: error.filter(|e| !e.is_empty()) }
}

/// What one spawned turn keeps between its lines and its close.
#[derive(Debug, Default)]
pub struct TurnState {
    pub aborted: bool,
    pub usage: Option<ProviderUsage>,
    /// Labels the context ring.
    pub model: Option<String>,
    pub started_at: i64,
    /// Running calls to their partial output.
    pub running: HashMap<String, String>,
    /// `codex exec` numbers items from `item_0` in every process: the retry of
    /// a resume needs names of its own.
    pub id_prefix: String,
    /// The root of every sub-agent this turn spawns.
    pub thread_id: Option<String>,
    pub forking: bool,
}

#[derive(Debug, Default)]
pub struct Routed {
    /// The text sent as a delta.
    pub surfaced: Option<String>,
    /// `thread.started`: the caller stores it, and consumes the fork if `bool`.
    pub thread_started: Option<(String, bool)>,
}

pub struct RouteContext<'a> {
    pub host: &'a dyn CodexHost,
    pub session_key: &'a str,
    pub config_model: Option<&'a str>,
}

fn text_of<'a>(event: &'a Value, keys: &[&str]) -> &'a str {
    keys.iter().find_map(|k| event[*k].as_str()).unwrap_or("")
}

/// `coerceArgs`. An array, which the CLI never sends, becomes index keys.
fn coerce_args(raw: Option<&Value>) -> Option<ToolArgs> {
    let wrap = |v: Value| Some(Map::from_iter([("value".to_string(), v)]));
    match raw? {
        Value::Null => None,
        Value::Object(map) => Some(map.clone()),
        Value::Array(items) => Some(items.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone())).collect()),
        Value::String(s) => match serde_json::from_str::<Value>(s) {
            Ok(Value::Object(map)) => Some(map),
            _ => wrap(Value::from(s.as_str())),
        },
        other => wrap(other.clone()),
    }
}

/// An MCP result is structured; the chat renders text.
fn item_text(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        other => Some(stringify(other)),
    }
}

fn text_delta(sink: &dyn StreamSink, full_text: &str, text: &str) -> Option<String> {
    if text.is_empty() {
        return None;
    }
    sink.event(StreamEvent::TextDelta { text: text.to_string(), full_text: format!("{full_text}{text}") });
    Some(text.to_string())
}

fn start(sink: &dyn StreamSink, id: &str, name: &str, args: Option<ToolArgs>) {
    sink.event(StreamEvent::ToolStart { tool_call_id: id.to_string(), name: name.to_string(), args });
}

fn update(sink: &dyn StreamSink, id: &str, partial: &str) {
    sink.event(StreamEvent::ToolUpdate { tool_call_id: id.to_string(), partial_result: partial.to_string() });
}

fn result(sink: &dyn StreamSink, id: &str, text: String, is_error: Option<bool>) {
    sink.event(StreamEvent::ToolResult { tool_call_id: id.to_string(), result: text, is_error });
}

fn finished_output(event: &Value, partial: Option<String>) -> Option<String> {
    event["output"].as_str().map(str::to_string).or_else(|| partial.filter(|p| !p.is_empty()))
}

fn stringified_outcome(event: &Value) -> String {
    present(&event["output"]).or_else(|| present(&event["result"])).map_or_else(|| "\"\"".to_string(), stringify)
}

/// `routeCodexEvent`: defensive about the shapes CLI versions use.
pub fn route_event(ctx: &RouteContext<'_>, state: Option<&mut TurnState>, event: &Value, sink: &dyn StreamSink, full_text: &str) -> Routed {
    let mut routed = Routed::default();
    let Some(kind) = event["type"].as_str().or_else(|| event["kind"].as_str()) else { return routed };

    if kind == "thread.started" {
        if let Some(thread_id) = event["thread_id"].as_str().filter(|t| !t.is_empty()) {
            let forking = state.as_deref().is_some_and(|s| s.forking);
            if let Some(state) = state {
                state.thread_id = Some(thread_id.to_string());
            }
            routed.thread_started = Some((thread_id.to_string(), forking));
        }
        return routed;
    }

    if matches!(kind, "item.completed" | "item.started" | "item.updated") {
        route_item(ctx, state, kind, &event["item"], sink, full_text, &mut routed);
        return routed;
    }

    match kind {
        "agent_message" | "assistant_message" | "message" => routed.surfaced = text_delta(sink, full_text, text_of(event, &["text", "content", "message"])),
        "agent_message_delta" | "delta" | "text_delta" => routed.surfaced = text_delta(sink, full_text, text_of(event, &["text", "delta"])),
        "exec_command_output_delta" | "command_output_delta" => {
            let id = text_of(event, &["command_id", "id"]);
            let data = text_of(event, &["data", "text", "delta"]);
            if !id.is_empty() && !data.is_empty() {
                match state.and_then(|s| s.running.get_mut(id)) {
                    Some(partial) => {
                        partial.push_str(data);
                        update(sink, id, partial);
                    }
                    None => update(sink, id, data),
                }
            }
        }
        "tool_call" | "tool_use" | "function_call" => {
            let id = event["id"].as_str().or_else(|| event["call_id"].as_str()).map_or_else(random_uuid, str::to_string);
            let name = event["name"].as_str().or_else(|| event["tool"].as_str()).unwrap_or("tool");
            if let Some(state) = state {
                state.running.insert(id.clone(), String::new());
            }
            start(sink, &id, name, coerce_args(present(&event["arguments"]).or_else(|| event.get("args"))));
        }
        "tool_result" | "function_result" => {
            let id = text_of(event, &["id", "call_id"]);
            let partial = state.and_then(|s| if id.is_empty() { None } else { s.running.remove(id) });
            result(sink, id, finished_output(event, partial).unwrap_or_else(|| stringified_outcome(event)), None);
        }
        "token_count" => {
            if let Some((usage, window_tokens)) = extract_context(event) {
                let tokens = ctx.host.context_tokens(&usage);
                let model = state.and_then(|s| s.model.clone()).or_else(|| ctx.config_model.map(str::to_string));
                if tokens > 0.0 {
                    sink.event(StreamEvent::ContextSize { tokens, model, window_tokens });
                }
            }
        }
        "turn.completed" => {
            if let (Some(state), Some(usage)) = (state, extract_usage(event)) {
                state.usage = Some(usage);
            }
        }
        // After a stop the CLI still flushes a `turn.failed`: its echo.
        "turn.failed" | "error" => {
            if !state.is_some_and(|s| s.aborted) {
                sink.event(StreamEvent::Error { error: extract_error_message(event) });
            }
        }
        _ => {}
    }
    routed
}

fn route_item(ctx: &RouteContext<'_>, mut state: Option<&mut TurnState>, kind: &str, item: &Value, sink: &dyn StreamSink, full_text: &str, routed: &mut Routed) {
    let item_type = item["type"].as_str().unwrap_or("");
    let prefix = state.as_deref().map_or("", |s| s.id_prefix.as_str()).to_string();
    let id = format!("{prefix}{}", item["id"].as_str().filter(|i| !i.is_empty()).map_or_else(random_uuid, str::to_string));

    match item_type {
        "agent_message" | "assistant_message" => routed.surfaced = text_delta(sink, full_text, text_of(item, &["text", "content"])),
        "context_compaction" => {
            if kind == "item.completed" {
                sink.event(StreamEvent::Compaction { marker: CompactionMarker { trigger: CompactionTrigger::Auto, pre_tokens: None, post_tokens: None } });
            }
        }
        "mcp_tool_call" => {
            let name = format!("mcp__{}__{}", item["server"].as_str().unwrap_or("mcp"), item["tool"].as_str().unwrap_or("tool"));
            if kind == "item.started" {
                if let Some(state) = state {
                    state.running.insert(id.clone(), String::new());
                }
                let args = coerce_args(item.get("arguments"));
                start(sink, &id, &name, args.clone());
                sink.event(StreamEvent::ToolExecStart { tool_call_id: id.clone() });
                // A spawned child's chat is hidden: no form there.
                if !ctx.host.is_spawned_child_session(ctx.session_key) {
                    if let Some(schema) = ctx.host.detect_user_input(&name, args.as_ref()) {
                        sink.event(StreamEvent::UserInputRequired { tool_call_id: id, tool_name: name, schema });
                    }
                }
            } else if kind == "item.updated" {
                sink.event(StreamEvent::ToolActivity { tool_call_id: id.clone() });
                if let Some(partial) = item_text(present(&item["result"]).unwrap_or(&item["error"])) {
                    if let Some(running) = state.and_then(|s| s.running.get_mut(&id)) {
                        running.clone_from(&partial);
                    }
                    update(sink, &id, &partial);
                }
            } else {
                let partial = state.and_then(|s| s.running.remove(&id));
                let failed_transport = !item["error"].is_null();
                let is_error = item["status"] == "failed" || failed_transport || item["result"]["isError"] == Value::Bool(true);
                let text = item_text(if failed_transport { &item["error"] } else { &item["result"] }).or(partial).unwrap_or_default();
                result(sink, &id, text, Some(is_error));
            }
        }
        "file_change" => {
            let Some(changes) = item["changes"].as_array().filter(|_| kind != "item.updated") else { return };
            // Only `completed` was applied.
            let failed = item["status"] != "completed";
            let error_text = if item["status"] == "failed" { "Patch not applied" } else { "Patch did not complete" };
            for (i, change) in changes.iter().enumerate() {
                let Some(path) = change["path"].as_str().filter(|p| !p.is_empty()) else { continue };
                let id = format!("{id}:{i}");
                if !state.as_deref().is_some_and(|s| s.running.contains_key(&id)) {
                    let name = if change["kind"] == "add" { "write" } else { "apply_patch" };
                    if let Some(state) = state.as_deref_mut() {
                        state.running.insert(id.clone(), String::new());
                    }
                    start(sink, &id, name, Some(Map::from_iter([("file_path".to_string(), Value::from(path))])));
                }
                if kind == "item.completed" {
                    if let Some(state) = state.as_deref_mut() {
                        state.running.remove(&id);
                    }
                    result(sink, &id, if failed { error_text.to_string() } else { String::new() }, Some(failed));
                }
            }
        }
        "command_execution" | "tool_call" => {
            let name = item["name"].as_str().or_else(|| item["command"].as_str()).unwrap_or("tool");
            if kind == "item.started" {
                if let Some(state) = state {
                    state.running.insert(id.clone(), String::new());
                }
                let mut args = coerce_args(present(&item["arguments"]).or_else(|| item.get("input")));
                // The call is named after its command, so the command also rides in the args.
                if let Some(command) = item["command"].as_str().filter(|c| !item["name"].is_string() && !trim(c).is_empty()) {
                    args.get_or_insert_with(Map::new).insert("command".into(), command.into());
                }
                start(sink, &id, name, args);
            } else if kind == "item.updated" {
                if let Some(aggregated) = item["aggregated_output"].as_str().or_else(|| item["output"].as_str()).filter(|a| !a.is_empty()) {
                    if let Some(running) = state.and_then(|s| s.running.get_mut(&id)) {
                        *running = aggregated.to_string();
                    }
                    update(sink, &id, aggregated);
                }
            } else {
                let partial = state.and_then(|s| s.running.remove(&id));
                let text = item["aggregated_output"].as_str().map(str::to_string).or_else(|| finished_output(item, partial)).unwrap_or_else(|| stringified_outcome(item));
                let failed = item["exit_code"].as_f64().is_some_and(|c| c != 0.0) || item["status"] == "failed";
                result(sink, &id, text, Some(failed));
            }
        }
        _ => {}
    }
}
