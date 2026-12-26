//! The work a closed turn leaves running: background agents, shells, monitors,
//! workflows and session crons. Every stdout line of a session is folded into a
//! [`BackgroundWork`]; every clock that may kill the child asks it. Nothing here
//! touches the process, the database or a clock.

use std::collections::HashSet;

use indexmap::{IndexMap, IndexSet};
use serde::Serialize;
use serde_json::{Map, Value};
use topics_server_core::js;

use super::text::{entries, parse_iso, str_of};
use super::wake_source::read_monitor_end;
use crate::ports::turn::StreamEvents;

/// How long background work is believed without news, by every clock.
pub const BACKGROUND_WORK_CAP_MS: i64 = 2 * 60 * 60_000;
/// How long a reported task or self-started command keeps the session busy.
pub const WAKE_QUEUED_MS: i64 = 60_000;
/// How long a wake still queued when a turn ends may take to open.
pub const WAKE_AFTER_RESULT_MS: i64 = 2_000;

/// A listed task, as the last snapshot gave it.
#[derive(Debug, Clone, PartialEq)]
pub struct ListedTask {
    pub kind: String,
    pub description: String,
    pub started_at: Option<i64>,
}

/// What is known about a task between its start and its report.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TaskFacts {
    /// The tool call that launched it.
    pub tool_use_id: Option<String>,
    /// Owned by a sub-agent: its report wakes that agent, not the model.
    pub subagent: bool,
    /// It was in a snapshot: a foreground Bash never is.
    pub listed: bool,
    pub monitor: bool,
    pub started_at: Option<i64>,
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TaskReport {
    pub description: String,
    pub monitor: bool,
    /// A Monitor's end as the CLI worded it.
    pub end: Option<String>,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Cron {
    pub recurring: bool,
    pub armed_at: i64,
    pub schedule: String,
}

/// One per process. The maps keep insertion order, as JavaScript's do.
#[derive(Debug, Clone, Default)]
pub struct BackgroundWork {
    pub tasks: IndexMap<String, ListedTask>,
    pub last_signal_at: i64,
    pub facts: IndexMap<String, TaskFacts>,
    pub wake_queued_at: Option<i64>,
    pub wake_due_by: Option<i64>,
    pub monitor_calls: HashSet<String>,
    pub cron_calls: HashSet<String>,
    pub crons: IndexMap<String, Cron>,
    pub commands: IndexSet<String>,
    pub fired: IndexSet<String>,
    pub command_started: bool,
    pub last_report: Option<TaskReport>,
    pub turn_ended_at: i64,
    pub init_at: i64,
    pub cli_cwd: Option<String>,
    pub cli_session_id: Option<String>,
    pub wake_read_up_to: i64,
}

impl BackgroundWork {
    pub fn new() -> Self {
        Self::default()
    }
}

fn non_empty(s: Option<&str>) -> Option<String> {
    s.filter(|s| !s.is_empty()).map(str::to_owned)
}

fn content_blocks(event: &Value) -> Option<&Vec<Value>> {
    event.get("message").and_then(|m| m.get("content")).and_then(Value::as_array)
}

/// Folds one stdout line. `unattended`: no turn of ours is registered, so a
/// `system/init` is the CLI waking itself.
pub fn note_background_line(work: &mut BackgroundWork, event: &Value, now: i64, unattended: bool, events: &dyn StreamEvents) {
    if let Some(snapshot) = events.read_background_tasks(event) {
        let before = std::mem::take(&mut work.tasks);
        for t in snapshot {
            if t.ambient {
                continue;
            }
            let started_at = before
                .get(&t.id)
                .and_then(|b| b.started_at)
                .or_else(|| work.facts.get(&t.id).and_then(|f| f.started_at))
                .unwrap_or(now);
            match work.facts.get_mut(&t.id) {
                Some(f) => {
                    f.listed = true;
                    f.started_at.get_or_insert(started_at);
                    if !t.description.is_empty() {
                        f.description = Some(t.description.clone());
                    }
                }
                None => {
                    work.facts.insert(
                        t.id.clone(),
                        TaskFacts {
                            listed: true,
                            started_at: Some(started_at),
                            description: non_empty(Some(&t.description)),
                            ..TaskFacts::default()
                        },
                    );
                }
            }
            work.tasks.insert(t.id, ListedTask { kind: t.kind, description: t.description, started_at: Some(started_at) });
        }
        // News only when our set changed, not when an ambient entry flips.
        if work.tasks.len() != before.len() || work.tasks.keys().any(|id| !before.contains_key(id)) {
            work.last_signal_at = now;
        }
        return;
    }
    let kind = str_of(event, "type");
    if kind == Some("assistant") {
        for b in content_blocks(event).into_iter().flatten() {
            let (Some("tool_use"), Some(id)) = (str_of(b, "type"), str_of(b, "id")) else { continue };
            match str_of(b, "name") {
                Some("Monitor") => {
                    work.monitor_calls.insert(id.to_owned());
                }
                Some("CronCreate") => {
                    work.cron_calls.insert(id.to_owned());
                }
                Some("CronDelete") => {
                    if let Some(cron) = b.get("input").and_then(|i| str_of(i, "id")) {
                        work.crons.shift_remove(cron);
                    }
                }
                _ => {}
            }
        }
    }
    if kind == Some("user") && !work.cron_calls.is_empty() {
        note_cron_scheduled(work, event, now);
    }
    if kind == Some("command_lifecycle") {
        let state = str_of(event, "state");
        if matches!(state, Some("queued" | "started")) {
            note_cron_fired(work, str_of(event, "command_uuid"), state == Some("queued"));
        }
        if state == Some("started") {
            work.command_started = true;
            // Until the init of that turn no turn is visible to any clock.
            if unattended {
                queue_wake(work, now);
            }
        }
    }
    if kind == Some("result") && str_of(event, "result") != Some("waiting for message") {
        work.turn_ended_at = now;
        if work.wake_queued_at.is_some() && work.wake_due_by.is_none() {
            work.wake_due_by = Some(now + WAKE_AFTER_RESULT_MS);
        }
    }
    if let (Some("system"), Some(subtype)) = (kind, str_of(event, "subtype")) {
        let id = str_of(event, "task_id");
        if subtype == "init" {
            work.wake_queued_at = None;
            work.wake_due_by = None;
            work.init_at = now;
            if let Some(cwd) = non_empty(str_of(event, "cwd")) {
                work.cli_cwd = Some(cwd);
            }
            if let Some(session) = non_empty(str_of(event, "session_id")) {
                work.cli_session_id = Some(session);
            }
            let command = std::mem::take(&mut work.command_started);
            // A wake with no command is the only news a silent Monitor gives.
            if unattended && !command && work.tasks.keys().any(|t| work.facts.get(t).is_some_and(|f| f.monitor)) {
                work.last_signal_at = now;
            }
            return;
        }
        let Some(id) = id.filter(|id| !id.is_empty() && subtype.starts_with("task_")) else { return };
        if subtype == "task_started" {
            let previous = work.facts.get(id).cloned().unwrap_or_default();
            let tool_use_id = str_of(event, "tool_use_id").map(str::to_owned).or(previous.tool_use_id);
            let monitor = tool_use_id.as_deref().is_some_and(|t| !t.is_empty() && work.monitor_calls.remove(t));
            let description = non_empty(str_of(event, "description")).or_else(|| non_empty(previous.description.as_deref()));
            let started_at = previous.started_at.or_else(|| work.tasks.get(id).and_then(|t| t.started_at)).unwrap_or(now);
            work.facts.insert(
                id.to_owned(),
                TaskFacts {
                    tool_use_id,
                    subagent: event.get("owned_by_subagent") == Some(&Value::Bool(true)),
                    listed: previous.listed,
                    monitor: monitor || previous.monitor,
                    started_at: Some(started_at),
                    description,
                },
            );
        }
        if subtype == "task_notification" {
            let facts = work.facts.shift_remove(id);
            // Only the model's own background task wakes the CLI.
            if let Some(f) = facts.filter(|f| f.listed && !f.subagent) {
                queue_wake(work, now);
                let summary = str_of(event, "summary").unwrap_or("");
                let description = non_empty(f.description.as_deref())
                    .or_else(|| work.tasks.get(id).and_then(|t| non_empty(Some(&t.description))))
                    .unwrap_or_else(|| summary.to_owned());
                let end = if f.monitor { read_monitor_end(summary).map(|m| m.1) } else { None };
                if !description.is_empty() {
                    work.last_report = Some(TaskReport { description, monitor: f.monitor, end, at: now });
                }
            }
        }
        if work.tasks.contains_key(id) {
            work.last_signal_at = now;
        }
        return;
    }
    if let Some(parent) = events.read_parent_tool_use_id(event) {
        if work.facts.iter().any(|(id, f)| f.tool_use_id.as_deref() == Some(parent.as_str()) && work.tasks.contains_key(id)) {
            work.last_signal_at = now;
        }
    }
}

/// CronCreate's result arms the cron under its id, unless durable or already
/// fired. Dated by the line, since a reattach replays the store with "now".
fn note_cron_scheduled(work: &mut BackgroundWork, event: &Value, now: i64) {
    for b in content_blocks(event).into_iter().flatten() {
        let (Some("tool_result"), Some(call)) = (str_of(b, "type"), str_of(b, "tool_use_id")) else { continue };
        if !work.cron_calls.remove(call) {
            continue;
        }
        let result = event.get("tool_use_result");
        let Some(id) = result.and_then(|r| str_of(r, "id")).filter(|id| !work.fired.contains(*id)) else { continue };
        if result.and_then(|r| r.get("durable")) == Some(&Value::Bool(true)) {
            continue;
        }
        let armed_at = str_of(event, "timestamp").and_then(parse_iso).unwrap_or(now);
        let schedule = result.and_then(|r| str_of(r, "humanSchedule")).unwrap_or(id).to_owned();
        let recurring = result.and_then(|r| r.get("recurring")) != Some(&Value::Bool(false));
        work.crons.insert(id.to_owned(), Cron { recurring, armed_at, schedule });
    }
}

/// The CLI does not say which cron fired: the oldest one-shot leaves, unless a
/// recurring one is armed too. Once per command.
fn note_cron_fired(work: &mut BackgroundWork, command: Option<&str>, queued: bool) {
    if let Some(command) = command {
        if !work.commands.insert(command.to_owned()) {
            return;
        }
    }
    if queued || work.crons.values().any(|c| c.recurring) {
        return;
    }
    if let Some((id, _)) = work.crons.shift_remove_index(0) {
        work.fired.insert(id);
    }
}

/// A replay folds every line with "now": the child's last write is the true age.
pub fn dated_by_last_write(work: &mut BackgroundWork, last_data_at: i64) {
    work.last_signal_at = work.last_signal_at.min(last_data_at);
    for at in work.tasks.values_mut().map(|t| &mut t.started_at).chain(work.facts.values_mut().map(|f| &mut f.started_at)) {
        *at = at.map(|started| if started != 0 { started.min(last_data_at) } else { started });
    }
    work.wake_queued_at = work.wake_queued_at.map(|at| at.min(last_data_at));
}

fn queue_wake(work: &mut BackgroundWork, now: i64) {
    work.wake_queued_at = Some(now);
    work.wake_due_by = None;
}

/// When the queued wake stops counting.
pub fn wake_queued_until(work: Option<&BackgroundWork>) -> Option<i64> {
    let work = work?;
    let bound = work.wake_queued_at? + WAKE_QUEUED_MS;
    Some(work.wake_due_by.map_or(bound, |due| bound.min(due)))
}

pub fn is_wake_queued(work: Option<&BackgroundWork>, now: i64) -> bool {
    wake_queued_until(work).is_some_and(|until| now < until)
}

/// Listed tasks with news within the bound.
pub fn has_live_tasks(work: Option<&BackgroundWork>, now: i64) -> bool {
    work.is_some_and(|w| !w.tasks.is_empty() && now - w.last_signal_at < BACKGROUND_WORK_CAP_MS)
}

/// Work that can speak while a turn of ours is open (not an armed cron).
pub fn has_task_work(work: Option<&BackgroundWork>, now: i64) -> bool {
    has_live_tasks(work, now) || is_wake_queued(work, now)
}

fn armed_crons(work: Option<&BackgroundWork>, now: i64) -> Vec<&Cron> {
    work.map_or_else(Vec::new, |w| w.crons.values().filter(|c| now - c.armed_at < BACKGROUND_WORK_CAP_MS).collect())
}

pub fn has_armed_cron(work: Option<&BackgroundWork>, now: i64) -> bool {
    !armed_crons(work, now).is_empty()
}

/// One chat line about work a clock closed.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ClosedWork {
    pub tasks: Vec<String>,
    pub why: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub cron: bool,
}

fn named(t: &ListedTask) -> &str {
    if t.description.is_empty() {
        &t.kind
    } else {
        &t.description
    }
}

/// What closing the CLI takes with it, named for the chat.
pub fn closed_work(work: Option<&BackgroundWork>, why: &str) -> Vec<ClosedWork> {
    let mut tasks: Vec<String> = work.map_or_else(Vec::new, |w| w.tasks.values().map(|t| named(t).to_owned()).collect());
    let crons: Vec<String> = work.map_or_else(Vec::new, |w| w.crons.values().map(|c| format!("{} (cron)", c.schedule)).collect());
    let line = |tasks, cron| ClosedWork { tasks, why: why.to_owned(), cron };
    let said = if why == "silent" {
        vec![line(tasks, false), line(crons, true)]
    } else {
        tasks.extend(crons);
        vec![line(tasks, false)]
    };
    said.into_iter().filter(|s| !s.tasks.is_empty()).collect()
}

/// `BackgroundWorkDetail` of `shared/background-work.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundWorkDetail {
    pub tasks: Vec<BackgroundTaskSummary>,
    pub last_signal_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundTaskSummary {
    #[serde(rename = "type")]
    pub kind: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
}

fn is_monitor(work: &BackgroundWork, id: &str) -> bool {
    work.facts.get(id).is_some_and(|f| f.monitor)
}

pub fn describe_background_work(work: Option<&BackgroundWork>, now: i64) -> BackgroundWorkDetail {
    let mut tasks: Vec<BackgroundTaskSummary> = match work.filter(|w| has_live_tasks(Some(w), now)) {
        Some(w) => w
            .tasks
            .iter()
            .map(|(id, t)| BackgroundTaskSummary {
                kind: if is_monitor(w, id) { "monitor".into() } else { t.kind.clone() },
                description: named(t).to_owned(),
                started_at: t.started_at.filter(|s| *s != 0),
            })
            .collect(),
        None => Vec::new(),
    };
    let crons = armed_crons(work, now);
    let last_signal_at = crons.iter().map(|c| c.armed_at).fold(work.map_or(0, |w| w.last_signal_at), i64::max);
    tasks.extend(crons.iter().map(|c| BackgroundTaskSummary {
        kind: "cron".into(),
        description: format!("{} (cron)", c.schedule),
        started_at: None,
    }));
    BackgroundWorkDetail { tasks, last_signal_at }
}

/// The named set as a string, to tell when it changed.
pub fn background_work_key(work: Option<&BackgroundWork>) -> String {
    let Some(work) = work else { return String::new() };
    let ids: Vec<String> =
        work.tasks.keys().map(|id| if is_monitor(work, id) { format!("m:{id}") } else { id.clone() }).collect();
    format!("{}|{}", ids.join(","), work.crons.len())
}

pub fn is_background_work_alive(work: Option<&BackgroundWork>, now: i64) -> bool {
    has_task_work(work, now) || has_armed_cron(work, now)
}

/// The work as the attention state counts it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AttentionBackground {
    /// `AttentionTaskMap`.
    pub tasks: Map<String, Value>,
    pub count: usize,
    pub kinds: Vec<String>,
}

fn attention_kind(kind: &str, monitor: bool) -> &'static str {
    if monitor {
        "monitor"
    } else if kind.contains("agent") {
        "agent"
    } else if kind.contains("workflow") {
        "workflow"
    } else {
        "bash"
    }
}

fn attention_task(kind: &str, label: &str, started_at: i64) -> Map<String, Value> {
    let mut task = Map::new();
    task.insert("kind".into(), kind.into());
    task.insert("label".into(), label.into());
    task.insert("startedAt".into(), js::iso_time(started_at).into());
    task
}

pub fn attention_background_of(work: Option<&BackgroundWork>, now: i64) -> AttentionBackground {
    let mut tasks = Map::new();
    if let Some(w) = work.filter(|w| has_live_tasks(Some(w), now)) {
        for (id, t) in &w.tasks {
            let task = attention_task(attention_kind(&t.kind, is_monitor(w, id)), named(t), t.started_at.unwrap_or(now));
            tasks.insert(id.clone(), task.into());
        }
    }
    for (id, c) in work.iter().flat_map(|w| &w.crons) {
        if now - c.armed_at >= BACKGROUND_WORK_CAP_MS {
            continue;
        }
        let mut task = attention_task("cron", &c.schedule, c.armed_at);
        if c.recurring {
            task.insert("recurring".into(), true.into());
        }
        tasks.insert(id.clone(), task.into());
    }
    if let Some(w) = work.filter(|w| is_wake_queued(Some(w), now)) {
        let label = w.last_report.as_ref().map_or("wake", |r| r.description.as_str());
        tasks.insert("wake".into(), attention_task("wake", label, w.wake_queued_at.unwrap_or(now)).into());
    }
    let mut kinds: Vec<String> = Vec::new();
    let mut count = 0;
    for (_, task) in entries(&tasks) {
        if task.get("recurring") == Some(&Value::Bool(true)) {
            continue;
        }
        count += 1;
        let kind = str_of(task, "kind").unwrap_or_default().to_owned();
        if !kinds.contains(&kind) {
            kinds.push(kind);
        }
    }
    AttentionBackground { tasks, count, kinds }
}
