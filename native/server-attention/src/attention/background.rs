//! `server/attention/background-tasks.ts`: a hook or a transcript line in, the
//! change to the subject's task map out.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{json, Map, Value};

use super::compose::{is_recurring, kind_of, TaskMap};
use super::js::{string_of, text, trim, truthy};
use crate::ports::MonitorEnds;

#[derive(Debug, Clone, PartialEq)]
pub enum TaskChange {
    Add { id: String, task: Value, replaces: Option<String> },
    Remove { id: String },
    RemoveKind { kind: String },
    RemoveOneShotCrons,
    Clear,
}

impl TaskChange {
    pub fn to_value(&self) -> Value {
        match self {
            TaskChange::Add { id, task, replaces } => {
                let mut v = json!({ "op": "add", "id": id, "task": task });
                if let Some(replaces) = replaces {
                    v["replaces"] = json!(replaces);
                }
                v
            }
            TaskChange::Remove { id } => json!({ "op": "remove", "id": id }),
            TaskChange::RemoveKind { kind } => json!({ "op": "remove-kind", "kind": kind }),
            TaskChange::RemoveOneShotCrons => json!({ "op": "remove-one-shot-crons" }),
            TaskChange::Clear => json!({ "op": "clear" }),
        }
    }

    pub fn from_value(v: &Value) -> Option<Self> {
        let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
        Some(match v["op"].as_str()? {
            "add" => TaskChange::Add { id: s("id")?, task: v.get("task").cloned().unwrap_or(Value::Null), replaces: s("replaces").filter(|r| !r.is_empty()) },
            "remove" => TaskChange::Remove { id: s("id")? },
            "remove-kind" => TaskChange::RemoveKind { kind: s("kind")? },
            "remove-one-shot-crons" => TaskChange::RemoveOneShotCrons,
            "clear" => TaskChange::Clear,
            _ => return None,
        })
    }
}

/// `typeof v === "string" && v.trim() ? v.trim() : null`.
fn str_of(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str).map(trim).filter(|s| !s.is_empty()).map(str::to_string)
}

fn joined_texts(items: &[Value]) -> String {
    items.iter().map(|c| c.get("text").and_then(Value::as_str).unwrap_or("")).collect::<Vec<_>>().join("\n")
}

fn response_text(h: &Value) -> String {
    let r = &h["tool_response"];
    if let Some(s) = r.as_str() {
        return s.to_string();
    }
    if let Some(s) = r["content"].as_str() {
        return s.to_string();
    }
    if let Some(items) = r["content"].as_array() {
        return joined_texts(items);
    }
    r["result"].as_str().unwrap_or("").to_string()
}

fn background_kind(h: &Value) -> Option<&'static str> {
    let in_background = h["tool_input"]["run_in_background"] == Value::Bool(true);
    match h["tool_name"].as_str()? {
        "Monitor" => Some("monitor"),
        "Workflow" => Some("workflow"),
        "CronCreate" => Some("cron"),
        "Bash" if in_background => Some("bash"),
        "Agent" | "Task" if in_background => Some("agent"),
        _ => None,
    }
}

fn label_of(h: &Value, kind: &str) -> String {
    let input = &h["tool_input"];
    str_of(input.get("description"))
        .or_else(|| str_of(input.get("command")))
        .or_else(|| str_of(input.get("name")))
        .or_else(|| str_of(h["tool_response"].get("humanSchedule")))
        .or_else(|| str_of(input.get("cron")))
        .or_else(|| str_of(input.get("prompt")).map(|p| super::js::head(&p, 80).to_string()))
        .unwrap_or_else(|| kind.to_string())
}

fn regex(cell: &'static OnceLock<Option<Regex>>, pattern: &str) -> Option<&'static Regex> {
    cell.get_or_init(|| Regex::new(pattern).ok()).as_ref()
}

fn cli_task_id(h: &Value) -> Option<String> {
    let r = &h["tool_response"];
    let from_fields = str_of(r.get("backgroundTaskId"))
        .or_else(|| str_of(r.get("agentId")))
        .or_else(|| str_of(r.get("taskId")))
        .or_else(|| if h["tool_name"] == "CronCreate" { str_of(r.get("id")) } else { None });
    if from_fields.is_some() {
        return from_fields;
    }
    static TASK_ID: OnceLock<Option<Regex>> = OnceLock::new();
    let text = response_text(h);
    regex(&TASK_ID, r"Task ID:[\s\x{feff}]*([A-Za-z0-9_-]+)")?.captures(&text).map(|c| c[1].to_string())
}

/// The changes one hook makes to the subject's task map. `at` dates a new task.
pub fn task_changes_of_hook(h: &Value, at: &str) -> Vec<TaskChange> {
    let add = |id: String, task: Value, replaces: Option<String>| vec![TaskChange::Add { id, task, replaces }];
    match h["hook_event_name"].as_str().unwrap_or("") {
        "SessionStart" | "SessionEnd" => vec![TaskChange::Clear],
        "MonitorArmed" => add("monitor:legacy".into(), json!({ "kind": "monitor", "label": "Monitor", "startedAt": at }), None),
        "MonitorClosed" => vec![TaskChange::RemoveKind { kind: "monitor".into() }],
        "PreToolUse" => {
            if h["tool_name"] == "CronDelete" {
                return Vec::new();
            }
            let Some(kind) = background_kind(h).filter(|k| *k != "cron") else { return Vec::new() };
            let id = h.get("tool_use_id").filter(|v| truthy(Some(v))).map(string_of).unwrap_or_else(|| format!("{kind}:{at}"));
            add(id, json!({ "kind": kind, "label": label_of(h, kind), "startedAt": at }), None)
        }
        "PostToolUse" => {
            if h["tool_name"] == "CronDelete" {
                return str_of(h["tool_input"].get("id")).map(|id| vec![TaskChange::Remove { id }]).unwrap_or_default();
            }
            let Some(kind) = background_kind(h) else { return Vec::new() };
            let id = cli_task_id(h);
            let task = json!({ "kind": kind, "label": label_of(h, kind), "startedAt": at });
            if kind == "cron" {
                let r = &h["tool_response"];
                let Some(id) = id.filter(|_| r["durable"] != Value::Bool(true)) else { return Vec::new() };
                let recurring = r["recurring"].as_bool().unwrap_or(h["tool_input"]["recurring"] != Value::Bool(false));
                let mut task = task;
                if recurring {
                    task["recurring"] = json!(true);
                }
                return add(id, task, None);
            }
            let Some(id) = id else { return Vec::new() };
            let replaces = h.get("tool_use_id").filter(|v| truthy(Some(v))).map(string_of).filter(|call| *call != id);
            add(id, task, replaces)
        }
        _ => Vec::new(),
    }
}

fn tag(body: &str, name: &str) -> Option<String> {
    let open = format!("<{name}>");
    let start = body.find(&open)? + open.len();
    let end = body[start..].find(&format!("</{name}>"))?;
    Some(trim(&body[start..start + end]).to_string())
}

/// The text of a line that carries a notification, and whether it only queues it.
fn notification_of(parsed: &Value) -> (String, bool) {
    match parsed["type"].as_str() {
        Some("user") => {
            let content = &parsed["message"]["content"];
            let text = content.as_str().map(str::to_string).or_else(|| content.as_array().map(|c| joined_texts(c)));
            (text.unwrap_or_default(), false)
        }
        Some("queue-operation") => match (parsed["content"].as_str(), parsed["operation"].as_str()) {
            (Some(content), Some("remove")) => (content.to_string(), false),
            (Some(content), Some("enqueue")) => (content.to_string(), true),
            _ => (String::new(), false),
        },
        _ => (String::new(), false),
    }
}

fn reports_end(body: &str, monitors: &dyn MonitorEnds) -> bool {
    if tag(body, "status").is_some_and(|s| !s.is_empty()) {
        return true;
    }
    static LAPSED: OnceLock<Option<Regex>> = OnceLock::new();
    let Some(event) = tag(body, "event") else { return true };
    regex(&LAPSED, r"^\[Monitor (?:expired|timed out|stopped)(?-u:\b)").is_some_and(|r| r.is_match(&event))
        || monitors.is_monitor_end(&tag(body, "summary").unwrap_or_default())
}

/// A task a transcript line reports finished.
#[derive(Debug, Clone, PartialEq)]
pub struct FinishedTask {
    pub id: String,
    pub tool_use_id: Option<String>,
}

impl FinishedTask {
    pub fn to_value(&self) -> Value {
        json!({ "id": self.id, "toolUseId": self.tool_use_id })
    }
}

fn ends_of_line(line: &str, queued: bool, monitors: &dyn MonitorEnds) -> Vec<FinishedTask> {
    let Ok(parsed) = serde_json::from_str::<Value>(line) else { return Vec::new() };
    let (content, is_queued) = notification_of(&parsed);
    if is_queued != queued {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut rest = content.as_str();
    while let Some(start) = rest.find("<task-notification>") {
        let after = &rest[start + "<task-notification>".len()..];
        let Some(end) = after.find("</task-notification>") else { break };
        let body = &after[..end];
        if let Some(id) = tag(body, "task-id").filter(|id| !id.is_empty()) {
            if reports_end(body, monitors) {
                out.push(FinishedTask { id, tool_use_id: tag(body, "tool-use-id") });
            }
        }
        rest = &after[end + "</task-notification>".len()..];
    }
    out
}

/// The tasks a transcript line reports as finished: notice delivered or let go.
pub fn finished_tasks_of_transcript_line(line: &str, monitors: &dyn MonitorEnds) -> Vec<FinishedTask> {
    ends_of_line(line, false, monitors)
}

/// The tasks whose end a transcript line only queues.
pub fn queued_tasks_of_transcript_line(line: &str, monitors: &dyn MonitorEnds) -> Vec<FinishedTask> {
    ends_of_line(line, true, monitors)
}

/// `{tasks, count, kinds}` of `withCommandTask` and `withSubagentTask`.
#[derive(Debug, Clone, PartialEq)]
pub struct Folded {
    pub tasks: TaskMap,
    pub count: usize,
    pub kinds: Vec<String>,
}

impl Folded {
    pub fn to_value(&self) -> Value {
        json!({ "tasks": self.tasks, "count": self.count, "kinds": self.kinds })
    }

    fn new(tasks: TaskMap) -> Self {
        let mut kinds: Vec<String> = Vec::new();
        let mut count = 0;
        for t in tasks.values().filter(|t| !is_recurring(t)) {
            count += 1;
            if !kinds.iter().any(|k| k == kind_of(t)) {
                kinds.push(kind_of(t).to_string());
            }
        }
        Self { tasks, count, kinds }
    }
}

fn without(tasks: &TaskMap, key: &str) -> Map<String, Value> {
    tasks.iter().filter(|(id, _)| *id != key).map(|(k, v)| (k.clone(), v.clone())).collect()
}

fn started_at<'a>(tasks: &'a TaskMap, key: &str, fallback: &'a str) -> &'a str {
    tasks.get(key).and_then(Value::as_object).and_then(|t| text(t, "startedAt")).unwrap_or(fallback)
}

/// `owed`: `running`, `wake-queued` or `none` (`commandWakeState`).
pub fn with_command_task(tasks: &TaskMap, owed: &str, at: &str) -> Folded {
    let mut out = without(tasks, "command");
    if owed != "none" {
        out.insert("command".into(), json!({ "kind": "command", "label": "run_command", "startedAt": started_at(tasks, "command", at) }));
    }
    Folded::new(out)
}

/// `owed`: `running`, `wake-queued` or `none` (`subagentWakeState`).
pub fn with_subagent_task(tasks: &TaskMap, owed: &str, at: &str) -> Folded {
    let mut out = without(tasks, "subagent");
    let kind = match owed {
        "running" => Some("subagent"),
        "wake-queued" => Some("wake"),
        _ => None,
    };
    if let Some(kind) = kind {
        out.insert("subagent".into(), json!({ "kind": kind, "label": "spawn_agent", "startedAt": started_at(tasks, "subagent", at) }));
    }
    Folded::new(out)
}
