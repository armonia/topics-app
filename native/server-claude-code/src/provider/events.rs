//! Decoding of the CLI's `stream-json` lines (`providers/claude/events.ts`).
//! Nothing here holds state: each function takes a line and returns a value.

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use serde_json::{Map, Value};
use topics_server_core::js::number;

use super::js;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StreamLineKind {
    Compaction,
    Noise,
    RateLimit,
    Partial,
    Result,
    Content,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StreamLine {
    pub kind: StreamLineKind,
    pub label: String,
}

/// A missing key, or one of another shape, reads as `null`.
static NULL: Value = Value::Null;

fn record<'a>(value: &'a Value, key: &str) -> &'a Value {
    value.get(key).filter(|v| v.is_object()).unwrap_or(&NULL)
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn non_empty<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    text(value, key).filter(|s| !s.is_empty())
}

fn num(value: &Value, key: &str) -> f64 {
    value.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

fn is_system(event: &Value, subtype: &str) -> bool {
    event["type"] == "system" && event["subtype"] == subtype
}

pub fn classify_stream_line(event: &Value) -> StreamLine {
    let kind_of = text(event, "type").unwrap_or("");
    let subtype = text(event, "subtype").unwrap_or("");
    let shown = if kind_of.is_empty() { "?" } else { kind_of };
    let label = if subtype.is_empty() { shown.to_owned() } else { format!("{shown}/{subtype}") };
    let kind = match kind_of {
        "system" if subtype == "compact_boundary" => StreamLineKind::Compaction,
        "rate_limit_event" => StreamLineKind::RateLimit,
        "system" => StreamLineKind::Noise,
        "stream_event" => StreamLineKind::Partial,
        "result" => StreamLineKind::Result,
        "assistant" | "user" => StreamLineKind::Content,
        _ => StreamLineKind::Unknown,
    };
    StreamLine { kind, label }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanUsageWindow {
    /// Percent, 0-100 (and past it on overage).
    pub utilization: f64,
    pub resets_at_ms: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanUsageReading {
    pub five_hour: Option<PlanUsageWindow>,
    pub seven_day: Option<PlanUsageWindow>,
}

/// The plan's windows out of a `rate_limit_event`: the CLI writes a fraction and
/// epoch seconds, everything downstream reads percent and milliseconds.
pub fn read_rate_limit_usage(event: &Value) -> Option<PlanUsageReading> {
    if event["type"] != "rate_limit_event" {
        return None;
    }
    let windows = record(record(event, "rate_limit_info"), "unifiedWindows");
    let window = |key| {
        let w = record(windows, key);
        let utilization = w.get("utilization")?.as_f64()?;
        let resets_at_ms = w.get("resetsAt").and_then(Value::as_f64).map(|s| s * 1_000.0);
        Some(PlanUsageWindow { utilization: utilization * 100.0, resets_at_ms })
    };
    let (five_hour, seven_day) = (window("five_hour"), window("seven_day"));
    (five_hour.is_some() || seven_day.is_some()).then_some(PlanUsageReading { five_hour, seven_day })
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiRetryLine {
    pub outage: bool,
    pub attempt: f64,
    pub max_attempts: f64,
    pub delay_ms: f64,
    /// HTTP status as text, or the CLI's error word.
    pub status: String,
}

/// A `system/api_retry` line.
pub fn read_api_retry(event: &Value) -> Option<ApiRetryLine> {
    if !is_system(event, "api_retry") {
        return None;
    }
    let or = |key, fallback| event.get(key).and_then(Value::as_f64).unwrap_or(fallback);
    let code = event.get("error_status");
    let status = match code.and_then(Value::as_f64) {
        Some(n) => number(n),
        None => text(event, "error").unwrap_or("error").to_owned(),
    };
    // `isApiDownStatus`: no status at all, or a 5xx.
    let outage = code.is_none_or(|c| c.is_null() || c.as_f64().is_some_and(|n| n >= 500.0));
    Some(ApiRetryLine { outage, attempt: or("attempt", 1.0), max_attempts: or("max_retries", 10.0), delay_ms: or("retry_delay_ms", 0.0), status })
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliCommand {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub argument_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub builtin: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aliases: Option<Vec<String>>,
}

static COMMAND_NAME: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_][a-zA-Z0-9:_-]*$").ok());

fn is_command_name(name: &str) -> bool {
    COMMAND_NAME.as_ref().is_some_and(|re| re.is_match(name))
}

/// The commands a `system/init` or `system/commands_changed` line lists; `None`
/// for any other line or an empty list.
pub fn read_cli_command_list(event: &Value) -> Option<Vec<CliCommand>> {
    if event["type"] != "system" {
        return None;
    }
    let bare = |name: String| CliCommand { name, description: None, argument_hint: None, builtin: None, aliases: None };
    let out: Vec<CliCommand> = match (text(event, "subtype"), event.get("slash_commands"), event.get("commands")) {
        (Some("init"), Some(Value::Array(names)), _) => names
            .iter()
            .filter_map(Value::as_str)
            .map(|raw| raw.strip_prefix('/').unwrap_or(raw))
            .filter(|name| is_command_name(name))
            .map(|name| bare(name.to_owned()))
            .collect(),
        (Some("commands_changed"), _, Some(Value::Array(commands))) => commands
            .iter()
            .filter_map(|c| {
                let name = text(c, "name").filter(|n| is_command_name(n))?;
                let aliases: Vec<String> = c["aliases"].as_array().into_iter().flatten().filter_map(Value::as_str).filter(|a| is_command_name(a)).map(str::to_owned).collect();
                Some(CliCommand {
                    description: non_empty(c, "description").map(str::to_owned),
                    argument_hint: non_empty(c, "argumentHint").map(str::to_owned),
                    builtin: (c["builtin"] == true).then_some(true),
                    aliases: (!aliases.is_empty()).then_some(aliases),
                    ..bare(name.to_owned())
                })
            })
            .collect(),
        _ => return None,
    };
    (!out.is_empty()).then_some(out)
}

/// The command a message invokes (`/name` at the start), lower-cased.
pub fn invoked_command_name(message: &str) -> Option<String> {
    let rest = message.trim_start_matches(js::is_space).strip_prefix('/')?;
    let first = rest.split(js::is_space).next().unwrap_or("");
    is_command_name(first).then(|| first.to_lowercase())
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CommandOutcome {
    pub command: &'static str,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// The outcome of `/compact` in a `system/status` line.
pub fn read_command_outcome(event: &Value) -> Option<CommandOutcome> {
    if !is_system(event, "status") {
        return None;
    }
    let result = text(event, "compact_result")?;
    Some(CommandOutcome { command: "compact", ok: result == "success", error: non_empty(event, "compact_error").map(str::to_owned) })
}

/// The text of an assistant message the CLI wrote itself (`model: "<synthetic>"`).
pub fn read_synthetic_text(event: &Value) -> Option<String> {
    if event["type"] != "assistant" || record(event, "message")["model"] != "<synthetic>" {
        return None;
    }
    let joined: String = read_event_content(event)
        .into_iter()
        .flatten()
        .filter(|b| b["type"] == "text")
        .filter_map(|b| b["text"].as_str())
        .collect();
    (!joined.is_empty()).then_some(joined)
}

/// Did this `result` close a turn the CLI answered by itself?
fn is_local_command_result(event: &Value) -> bool {
    event["type"] == "result"
        && event["num_turns"].as_f64() == Some(0.0)
        && event["is_error"] != true
        && event.get("total_cost_usd").is_none_or(|c| c.is_null() || c.as_f64() == Some(0.0))
}

/// Is the synthetic text of this turn the answer of a command?
pub fn is_command_answer(turn_invoked_command: bool, result_event: &Value) -> bool {
    turn_invoked_command && is_local_command_result(result_event)
}

/// The parent of a sub-session line (the child of a `Task`).
pub fn read_parent_tool_use_id(event: &Value) -> Option<&str> {
    non_empty(event, "parent_tool_use_id")
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BackgroundTaskEntry {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub description: String,
    /// Not activity: not work to wait for.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ambient: Option<bool>,
}

/// The whole set of background work of a `background_tasks_changed` line: the
/// caller replaces its view with it.
pub fn read_background_tasks(event: &Value) -> Option<Vec<BackgroundTaskEntry>> {
    if !is_system(event, "background_tasks_changed") {
        return None;
    }
    let tasks = event["tasks"].as_array()?;
    Some(
        tasks
            .iter()
            .filter_map(|t| {
                Some(BackgroundTaskEntry {
                    id: non_empty(t, "task_id")?.to_owned(),
                    kind: text(t, "task_type").unwrap_or("").to_owned(),
                    description: text(t, "description").unwrap_or("").to_owned(),
                    ambient: (t["ambient"] == true).then_some(true),
                })
            })
            .collect(),
    )
}

/// The content blocks of an `assistant`/`user` line, nested or flat.
pub fn read_event_content(event: &Value) -> Option<&Vec<Value>> {
    if event["type"] != "assistant" && event["type"] != "user" {
        return None;
    }
    record(event, "message")["content"].as_array().or_else(|| event["content"].as_array())
}

/// The usage of one model call. `input_tokens` is the total read;
/// `cache_creation_1h` is a share of `cache_creation`.
#[derive(Debug, Clone, PartialEq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallUsage {
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub cache_read: f64,
    pub cache_creation: f64,
    pub cache_creation1h: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fast_mode: Option<bool>,
}

/// Usage and model of one `assistant` line; `None` without a `usage`.
pub fn read_assistant_call_usage(event: &Value) -> Option<CallUsage> {
    if event["type"] != "assistant" {
        return None;
    }
    let message = record(event, "message");
    let usage = message.get("usage").filter(|u| u.is_object())?;
    let cache_read = num(usage, "cache_read_input_tokens");
    let cache_creation = num(usage, "cache_creation_input_tokens");
    Some(CallUsage {
        input_tokens: num(usage, "input_tokens") + cache_read + cache_creation,
        output_tokens: num(usage, "output_tokens"),
        cache_read,
        cache_creation,
        cache_creation1h: num(record(usage, "cache_creation"), "ephemeral_1h_input_tokens"),
        model: non_empty(message, "model").map(str::to_owned),
        fast_mode: match text(usage, "speed") {
            Some("fast") => Some(true),
            Some("standard") => Some(false),
            _ => None,
        },
    })
}

/// The id of the API call: the CLI repeats one `usage` on every block of it.
pub fn read_assistant_message_id(event: &Value) -> Option<&str> {
    if event["type"] != "assistant" {
        return None;
    }
    non_empty(record(event, "message"), "id")
}

/// The context size that call saw; 0 means nothing to say.
pub fn read_assistant_context_tokens(event: &Value) -> f64 {
    let usage = record(record(event, "message"), "usage");
    ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"].iter().map(|k| num(usage, k).max(0.0)).sum()
}

/// One of the `k` equal shares of a call, rounded down.
pub fn split_call_usage(usage: &CallUsage, k: f64) -> CallUsage {
    let d = if k > 0.0 { k } else { 1.0 };
    let part = |n: f64| (n / d).floor();
    CallUsage {
        input_tokens: part(usage.input_tokens),
        output_tokens: part(usage.output_tokens),
        cache_read: part(usage.cache_read),
        cache_creation: part(usage.cache_creation),
        cache_creation1h: part(usage.cache_creation1h),
        model: usage.model.clone().filter(|m| !m.is_empty()),
        fast_mode: usage.fast_mode,
    }
}

/// `ProviderUsage` of a `result` line: the sum over the turn, not the context.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultUsage {
    pub input_tokens: f64,
    pub output_tokens: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_creation: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_creation1h: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_read: Option<f64>,
}

pub fn read_result_usage(event: &Value) -> ResultUsage {
    let usage = record(event, "usage");
    let cache_creation = num(usage, "cache_creation_input_tokens");
    let cache_creation1h = num(record(usage, "cache_creation"), "ephemeral_1h_input_tokens");
    let cache_read = num(usage, "cache_read_input_tokens");
    let present = |n: f64| (n != 0.0).then_some(n);
    ResultUsage {
        input_tokens: num(usage, "input_tokens") + cache_creation + cache_read,
        output_tokens: num(usage, "output_tokens"),
        cache_creation: present(cache_creation),
        cache_creation1h: present(cache_creation1h),
        cache_read: present(cache_read),
    }
}

/// The error text of a failed `result`, flattened.
pub fn read_result_error_text(event: &Value) -> Option<String> {
    if event["is_error"] != true && event["subtype"] != "error_during_execution" {
        return None;
    }
    let mut parts = vec![text(event, "subtype").unwrap_or("").to_owned()];
    parts.extend(event["errors"].as_array().into_iter().flatten().map(js::string));
    Some(parts.join(" "))
}

/// The part of `stream_event` that is consumed.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PartialToolEvent {
    ToolStart { index: f64, id: String, name: String },
    InputDelta { index: f64, chunk: String },
    BlockStop { index: f64 },
    ThinkingStart { index: f64 },
    TextDelta { index: f64, text: String },
}

pub fn decode_partial_stream_event(event: &Value) -> Option<PartialToolEvent> {
    if event["type"] != "stream_event" || read_parent_tool_use_id(event).is_some() {
        return None;
    }
    let inner = record(event, "event");
    let index = inner["index"].as_f64().unwrap_or(-1.0);
    match text(inner, "type")? {
        "content_block_start" => {
            let block = record(inner, "content_block");
            match text(block, "type")? {
                "thinking" | "redacted_thinking" => Some(PartialToolEvent::ThinkingStart { index }),
                "tool_use" => {
                    let id = non_empty(block, "id")?.to_owned();
                    let name = block.get("name").filter(|n| !n.is_null()).map(js::string).unwrap_or_default();
                    Some(PartialToolEvent::ToolStart { index, id, name })
                }
                _ => None,
            }
        }
        "content_block_delta" => {
            let delta = record(inner, "delta");
            match text(delta, "type")? {
                "text_delta" => non_empty(delta, "text").map(|t| PartialToolEvent::TextDelta { index, text: t.to_owned() }),
                "input_json_delta" => Some(PartialToolEvent::InputDelta { index, chunk: text(delta, "partial_json")?.to_owned() }),
                _ => None,
            }
        }
        "content_block_stop" => Some(PartialToolEvent::BlockStop { index }),
        _ => None,
    }
}

/// The buffered input of a tool: `{}` when empty, `None` when not an object.
pub fn parse_tool_input_buffer(buffer: &str) -> Option<Map<String, Value>> {
    if buffer.is_empty() {
        return Some(Map::new());
    }
    match serde_json::from_str(buffer) {
        Ok(Value::Object(map)) => Some(map),
        _ => None,
    }
}
