//! `lib/claude-session-state.ts`: pure derivation of a session's state.
//!
//! Where Bun tells "nothing moved" by returning the same object, these return
//! `None`; `Some` is a new object, to be committed even if equal.

use serde_json::{Map, Value};

use super::jsval::{self, strict_eq, truthy};
use crate::api::{Phase, SessionState};

pub const BUSY_SPINNER_PHASES: [Phase; 3] = [Phase::Starting, Phase::Running, Phase::ToolRunning];

/// The phases a row may hold, with their names.
pub const ALL_PHASES: [(Phase, &str); 10] = [
    (Phase::Starting, "starting"),
    (Phase::Running, "running"),
    (Phase::ToolRunning, "tool-running"),
    (Phase::AwaitingUser, "awaiting-user"),
    (Phase::AwaitingApproval, "awaiting-approval"),
    (Phase::Paused, "paused"),
    (Phase::Completed, "completed"),
    (Phase::Error, "error"),
    (Phase::Dormant, "dormant"),
    (Phase::Watching, "watching"),
];

pub fn phase_name(p: Phase) -> &'static str {
    ALL_PHASES.iter().find(|(q, _)| *q == p).map_or("crashed", |(_, n)| n)
}

pub fn is_terminal_phase(p: Phase) -> bool {
    matches!(p, Phase::Completed | Phase::Error)
}

pub fn is_active_phase(p: Phase) -> bool {
    matches!(
        p,
        Phase::Starting | Phase::Running | Phase::ToolRunning | Phase::AwaitingUser | Phase::AwaitingApproval | Phase::Watching
    )
}

pub fn is_turn_work_phase(p: Phase) -> bool {
    matches!(p, Phase::Running | Phase::ToolRunning | Phase::Watching)
}

pub const KNOWN_HOOK_EVENTS: [&str; 10] = [
    "SessionStart",
    "SessionEnd",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "Notification",
    "Stop",
    "SubagentStop",
    "MonitorArmed",
    "MonitorClosed",
];

pub fn is_known_hook_event(name: &str) -> bool {
    KNOWN_HOOK_EVENTS.contains(&name)
}

const TOPICS_ASK_TOOL: &str = "mcp__topics__ask_user_question";

pub fn arms_background_watch(tool: Option<&Value>) -> bool {
    tool.and_then(Value::as_str) == Some("Monitor")
}

pub fn is_human_input_tool(tool: Option<&Value>) -> bool {
    matches!(tool.and_then(Value::as_str), Some("AskUserQuestion" | "ExitPlanMode" | TOPICS_ASK_TOOL))
}

fn object<const N: usize>(entries: [(&str, Option<Value>); N]) -> Value {
    Value::Object(entries.into_iter().filter_map(|(k, v)| Some((k.to_string(), v?))).collect::<Map<_, _>>())
}

fn non_blank(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str).filter(|s| !jsval::trim(s).is_empty())
}

fn human_input_approval(tool: Option<&Value>, input: Option<&Value>, now: i64) -> Value {
    if tool.and_then(Value::as_str) == Some("ExitPlanMode") {
        let prompt = non_blank(input.and_then(|i| i.get("plan"))).unwrap_or("Approve plan?");
        return object([("kind", Some("plan".into())), ("prompt", Some(prompt.into())), ("requestedAt", Some(now.into()))]);
    }
    let first = input.and_then(|i| i.get("questions")).and_then(Value::as_array).and_then(|q| q.first());
    let prompt = non_blank(first.and_then(|q| q.get("question"))).unwrap_or("Claude is asking a question");
    object([
        ("kind", Some("other".into())),
        ("prompt", Some(prompt.into())),
        ("requestedAt", Some(now.into())),
        ("question", Some(true.into())),
    ])
}

#[derive(Default)]
struct Change {
    phase: Option<Phase>,
    pending_approval: Option<Option<Value>>,
    last_tool: Option<Option<Value>>,
    jsonl_path: Option<String>,
    error: Option<Option<Value>>,
    monitor_armed: Option<bool>,
}

fn same(a: Option<&Value>, b: Option<&Value>, keys: &[&str]) -> bool {
    match (a.filter(|v| truthy(v)), b.filter(|v| truthy(v))) {
        (None, None) => true,
        (Some(a), Some(b)) => keys.iter().all(|k| strict_eq(a.get(*k), b.get(*k))),
        _ => false,
    }
}

/// `None` when nothing structural changes.
fn changed(base: &SessionState, c: Change, now: i64) -> Option<SessionState> {
    let phase_changed = c.phase.is_some_and(|p| p != base.phase);
    let approval = c
        .pending_approval
        .as_ref()
        .is_some_and(|a| !same(a.as_ref(), base.pending_approval.as_ref(), &["kind", "prompt", "requestedAt"]));
    let tool = c.last_tool.as_ref().is_some_and(|t| !same(t.as_ref(), base.last_tool.as_ref(), &["name", "startedAt"]));
    let jsonl = c.jsonl_path.as_ref().is_some_and(|p| Some(p) != base.jsonl_path.as_ref());
    let error = c.error.as_ref().is_some_and(|e| !same(e.as_ref(), base.error.as_ref(), &["code", "message", "failedAt"]));
    let monitor = c.monitor_armed.is_some_and(|m| m != base.monitor_armed.unwrap_or(false));
    if !(phase_changed || approval || tool || jsonl || error || monitor) {
        return None;
    }
    let next_phase = c.phase.unwrap_or(base.phase);
    let turn_started = phase_changed && is_turn_work_phase(next_phase) && !is_turn_work_phase(base.phase);
    let mut s = base.clone();
    s.phase = next_phase;
    if phase_changed {
        s.phase_updated_at = now;
    }
    if turn_started {
        s.turn_started_at = Some(now);
    }
    if let Some(a) = c.pending_approval {
        s.pending_approval = a;
    }
    if let Some(t) = c.last_tool {
        s.last_tool = t;
    }
    if let Some(p) = c.jsonl_path {
        s.jsonl_path = Some(p);
    }
    if let Some(e) = c.error {
        s.error = e;
    }
    if let Some(m) = c.monitor_armed {
        s.monitor_armed = Some(m);
    }
    s.rev = base.rev.saturating_add(1);
    s.updated_at = now;
    Some(s)
}

/// `transition`: the base itself when nothing changes.
fn transition(base: SessionState, c: Change, now: i64) -> SessionState {
    changed(&base, c, now).unwrap_or(base)
}

fn idle(phase: Phase) -> Change {
    Change { phase: Some(phase), pending_approval: Some(None), last_tool: Some(None), ..Change::default() }
}

/// `applyHook`. `Err` where Bun throws (a permission kind that is not a string).
pub fn apply_hook(prev: &SessionState, hook: &Value, now: i64, counting_tasks: Option<u64>) -> Result<SessionState, crate::api::Error> {
    let waiting = counting_tasks.map_or(prev.monitor_armed.unwrap_or(false), |n| n > 0);
    let mut base = prev.clone();
    base.last_hook_at = Some(now);
    base.updated_at = now;
    let tool_name = hook.get("tool_name");

    Ok(match hook.get("hook_event_name").and_then(Value::as_str) {
        Some("SessionStart") => {
            let path = hook.get("transcript_path").and_then(Value::as_str).map(str::to_string).or_else(|| prev.jsonl_path.clone());
            let c = Change { error: Some(None), monitor_armed: Some(false), jsonl_path: path, ..idle(Phase::Starting) };
            transition(base, c, now)
        }
        Some("UserPromptSubmit") => {
            let c = Change { phase: Some(Phase::Running), pending_approval: Some(None), error: Some(None), ..Change::default() };
            transition(base, c, now)
        }
        Some("PreToolUse") => {
            if is_human_input_tool(tool_name) {
                let c = Change {
                    phase: Some(Phase::AwaitingApproval),
                    pending_approval: Some(Some(human_input_approval(tool_name, hook.get("tool_input"), now))),
                    last_tool: Some(None),
                    ..Change::default()
                };
                return Ok(transition(base, c, now));
            }
            let tool = tool_name.filter(|n| truthy(n)).map(|n| {
                object([("name", Some(n.clone())), ("input", hook.get("tool_input").cloned()), ("startedAt", Some(now.into()))])
            });
            let c = Change {
                phase: Some(Phase::ToolRunning),
                last_tool: Some(tool),
                monitor_armed: arms_background_watch(tool_name).then_some(true),
                pending_approval: Some(None),
                ..Change::default()
            };
            transition(base, c, now)
        }
        Some("PostToolUse") => {
            let c = if matches!(prev.phase, Phase::ToolRunning | Phase::AwaitingApproval) {
                idle(Phase::Running)
            } else {
                Change { phase: Some(prev.phase), last_tool: Some(None), ..Change::default() }
            };
            transition(base, c, now)
        }
        Some("Notification") => {
            if !detect_approval(hook) {
                return Ok(base);
            }
            let approval = object([
                ("kind", Some(approval_kind(hook)?.into())),
                ("prompt", Some(approval_prompt(hook).into())),
                ("requestedAt", Some(now.into())),
            ]);
            let c = Change { phase: Some(Phase::AwaitingApproval), pending_approval: Some(Some(approval)), ..Change::default() };
            transition(base, c, now)
        }
        Some("Stop") => transition(base, idle(if waiting { Phase::Watching } else { Phase::AwaitingUser }), now),
        Some("MonitorArmed") => {
            let c = if prev.phase == Phase::AwaitingApproval {
                Change { monitor_armed: Some(true), ..Change::default() }
            } else {
                Change { monitor_armed: Some(true), ..idle(Phase::Watching) }
            };
            transition(base, c, now)
        }
        Some("MonitorClosed") => {
            let c = if prev.phase == Phase::Watching && !counting_tasks.is_some_and(|n| n > 0) {
                Change { monitor_armed: Some(false), ..idle(Phase::AwaitingUser) }
            } else {
                Change { monitor_armed: Some(false), ..Change::default() }
            };
            transition(base, c, now)
        }
        Some("SessionEnd") => transition(base, Change { monitor_armed: Some(false), ..idle(Phase::Completed) }, now),
        _ => base,
    })
}

/// A correction of the `Stop`'s verdict, dated at it.
fn resettle(prev: &SessionState, phase: Phase, now: i64) -> Option<SessionState> {
    let mut s = changed(prev, Change { phase: Some(phase), ..Change::default() }, now)?;
    s.phase_updated_at = prev.phase_updated_at;
    Some(s)
}

/// `applyStaleHook`.
pub fn apply_stale_hook(prev: &SessionState, hook: &Value, now: i64, counting_tasks: Option<u64>) -> Option<SessionState> {
    if hook.get("hook_event_name").and_then(Value::as_str) == Some("SessionStart") {
        let path = hook.get("transcript_path").and_then(Value::as_str)?;
        if prev.jsonl_path.as_deref() == Some(path) {
            return None;
        }
        return changed(prev, Change { jsonl_path: Some(path.to_string()), ..Change::default() }, now);
    }
    if prev.phase == Phase::AwaitingUser && counting_tasks.unwrap_or(0) > 0 {
        return resettle(prev, Phase::Watching, now);
    }
    if prev.phase == Phase::Watching && counting_tasks == Some(0) {
        return resettle(prev, Phase::AwaitingUser, now);
    }
    None
}

/// `settleWatching`.
pub fn settle_watching(prev: &SessionState, counting_tasks: u64, drained: bool, now: i64) -> Option<SessionState> {
    if prev.phase != Phase::Watching || counting_tasks > 0 || !drained {
        return None;
    }
    resettle(prev, Phase::AwaitingUser, now)
}

/// `newSessionFromByteZero`.
pub fn new_session_from_byte_zero(prev: &SessionState, mut next: SessionState, hook: &Value) -> SessionState {
    let startup = hook.get("hook_event_name").and_then(Value::as_str) == Some("SessionStart")
        && hook.get("source").and_then(Value::as_str) == Some("startup");
    if startup && next.jsonl_path.as_deref().is_some_and(|p| !p.is_empty()) && next.jsonl_path != prev.jsonl_path {
        next.jsonl_offset = 0;
    }
    next
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineKind {
    User,
    Assistant,
    ToolUse,
    ToolResult,
    Summary,
    Meta,
    Other,
}

/// `JsonlEvent`.
#[derive(Debug, Clone, PartialEq)]
pub struct JsonlEvent {
    pub kind: LineKind,
    pub ts: Option<i64>,
    pub name: Option<Value>,
    pub input: Option<Value>,
    pub raw: Value,
}

/// `applyJsonlEvent`.
pub fn apply_jsonl_event(prev: &SessionState, event: &JsonlEvent, now: i64) -> Option<SessionState> {
    if is_terminal_phase(prev.phase) || event.ts.is_some_and(|ts| ts < prev.phase_updated_at) {
        return None;
    }
    let at = event.ts.unwrap_or(now);
    let mut base = prev.clone();
    base.updated_at = at;
    let waiting_on_tool = matches!(prev.phase, Phase::ToolRunning | Phase::AwaitingApproval);
    let c = match event.kind {
        LineKind::User => Change { phase: Some(Phase::Running), pending_approval: Some(None), ..Change::default() },
        LineKind::Assistant if !matches!(prev.phase, Phase::Running | Phase::AwaitingApproval) => idle(Phase::Running),
        LineKind::ToolUse if is_human_input_tool(event.name.as_ref()) => Change {
            phase: Some(Phase::AwaitingApproval),
            pending_approval: Some(Some(human_input_approval(event.name.as_ref(), event.input.as_ref(), at))),
            last_tool: Some(None),
            ..Change::default()
        },
        LineKind::ToolUse => {
            let name = event.name.clone().filter(truthy).unwrap_or_else(|| "unknown".into());
            let tool = object([("name", Some(name)), ("input", event.input.clone()), ("startedAt", Some(at.into()))]);
            Change { phase: Some(Phase::ToolRunning), last_tool: Some(Some(tool)), ..Change::default() }
        }
        LineKind::ToolResult if waiting_on_tool => idle(Phase::Running),
        _ => return Some(base),
    };
    Some(transition(base, c, at))
}

#[derive(Debug, Clone, Copy)]
pub struct ReaperConfig {
    pub tool_running_timeout_ms: i64,
    pub awaiting_approval_timeout_ms: i64,
    pub start_timeout_ms: i64,
    pub running_timeout_ms: i64,
    pub abandoned_timeout_ms: i64,
}

impl Default for ReaperConfig {
    fn default() -> Self {
        Self {
            tool_running_timeout_ms: 10 * 60_000,
            awaiting_approval_timeout_ms: 10 * 60_000,
            start_timeout_ms: 5 * 60_000,
            running_timeout_ms: 10 * 60_000,
            abandoned_timeout_ms: 60 * 60_000,
        }
    }
}

fn error_value(code: &str, message: String, now: i64) -> Value {
    object([("code", Some(code.into())), ("message", Some(message.into())), ("failedAt", Some(now.into()))])
}

fn touched(prev: &SessionState, c: Change, now: i64) -> SessionState {
    let mut base = prev.clone();
    base.updated_at = now;
    transition(base, c, now)
}

/// `reapStaleSession`.
pub fn reap_stale_session(prev: &SessionState, now: i64, config: &ReaperConfig, pty_idle_ms: Option<i64>) -> Option<SessionState> {
    if is_terminal_phase(prev.phase) {
        return None;
    }
    let age = now - prev.phase_updated_at;
    let c = match prev.phase {
        Phase::ToolRunning if age >= config.tool_running_timeout_ms => {
            Change { phase: Some(Phase::Running), last_tool: Some(None), ..Change::default() }
        }
        Phase::Running
            if pty_idle_ms.is_some_and(|i| i >= config.running_timeout_ms)
                || (pty_idle_ms.is_none() && now - prev.updated_at >= config.abandoned_timeout_ms) =>
        {
            idle(Phase::Dormant)
        }
        Phase::AwaitingApproval if age >= config.awaiting_approval_timeout_ms => {
            Change { phase: Some(Phase::Paused), ..Change::default() }
        }
        Phase::Starting if age >= config.start_timeout_ms => Change {
            phase: Some(Phase::Error),
            error: Some(Some(error_value("start-timeout", "Session never produced its first event".into(), now))),
            ..Change::default()
        },
        _ => return None,
    };
    Some(touched(prev, c, now))
}

/// `markPtyCrash`.
pub fn mark_pty_crash(prev: &SessionState, exit_code: i32, now: i64) -> Option<SessionState> {
    if is_terminal_phase(prev.phase) {
        return None;
    }
    let error = error_value("pty-crashed", format!("PTY exited with code {exit_code}"), now);
    Some(touched(prev, Change { error: Some(Some(error)), ..idle(Phase::Error) }, now))
}

/// `markDormant`.
pub fn mark_dormant(prev: &SessionState, now: i64) -> Option<SessionState> {
    if prev.phase == Phase::Dormant || is_terminal_phase(prev.phase) {
        return None;
    }
    Some(touched(prev, idle(Phase::Dormant), now))
}

/// `reviveOnPtyActivity`.
pub fn revive_on_pty_activity(prev: &SessionState, now: i64) -> Option<SessionState> {
    if prev.phase != Phase::Dormant {
        return None;
    }
    Some(touched(prev, Change { phase: Some(Phase::Running), ..Change::default() }, now))
}

/// `makeInitialState`.
pub fn make_initial_state(claude_session_id: &str, session_key: Option<&str>, now: i64, jsonl_path: Option<&str>) -> SessionState {
    SessionState {
        session_key: session_key.map(str::to_string),
        claude_session_id: claude_session_id.to_string(),
        phase: Phase::Starting,
        phase_updated_at: now,
        turn_started_at: None,
        jsonl_path: jsonl_path.map(str::to_string),
        jsonl_offset: 0,
        import_offset: None,
        pending_approval: None,
        last_tool: None,
        last_hook_at: None,
        rev: 0,
        error: None,
        monitor_armed: None,
        created_at: now,
        updated_at: now,
    }
}

fn user_line_text(content: Option<&Value>) -> &str {
    match content {
        Some(Value::String(s)) => s,
        Some(Value::Array(blocks)) => blocks
            .iter()
            .find(|c| c.get("type").and_then(Value::as_str) == Some("text") && c.get("text").is_some_and(Value::is_string))
            .and_then(|c| c.get("text"))
            .and_then(Value::as_str)
            .unwrap_or(""),
        _ => "",
    }
}

fn is_meta_user_line(obj: &Value) -> bool {
    if obj.get("isMeta") == Some(&Value::Bool(true)) || obj.get("isCompactSummary") == Some(&Value::Bool(true)) {
        return true;
    }
    let text = user_line_text(obj.get("message").and_then(|m| m.get("content"))).trim_start_matches(jsval::is_space);
    ["<command-name>", "<local-command", "[Request interrupted"].iter().any(|p| text.starts_with(p))
}

/// `opensTurn`.
pub fn opens_turn(ev: &JsonlEvent) -> bool {
    ev.kind == LineKind::User
        || (ev.kind == LineKind::Meta
            && ev.raw.get("isMeta") == Some(&Value::Bool(true))
            && ev.raw.get("turnOrigin").is_some_and(Value::is_string))
}

/// `parseJsonlLine`.
pub fn parse_jsonl_line(line: &str) -> Option<JsonlEvent> {
    let trimmed = jsval::trim(line);
    if trimmed.is_empty() {
        return None;
    }
    let event = |kind, ts, raw| JsonlEvent { kind, ts, name: None, input: None, raw };
    let Some(obj) = jsval::parse(trimmed) else {
        return Some(event(LineKind::Other, None, trimmed.into()));
    };
    if !obj.is_object() && !obj.is_array() {
        return Some(event(LineKind::Other, None, obj));
    }
    let ts = obj.get("timestamp").and_then(Value::as_str).and_then(jsval::date_parse);
    let blocks = obj.get("message").and_then(|m| m.get("content")).and_then(Value::as_array);
    let block = |t: &str| blocks.and_then(|b| b.iter().find(|c| c.get("type").and_then(Value::as_str) == Some(t)));
    Some(match obj.get("type").and_then(Value::as_str) {
        Some("summary") => event(LineKind::Summary, ts, obj),
        Some("assistant") => match block("tool_use") {
            Some(tu) => {
                let (name, input) = (tu.get("name").cloned(), tu.get("input").cloned());
                JsonlEvent { kind: LineKind::ToolUse, ts, name, input, raw: obj }
            }
            None => event(LineKind::Assistant, ts, obj),
        },
        Some("user") => {
            let kind = if block("tool_result").is_some() {
                LineKind::ToolResult
            } else if is_meta_user_line(&obj) {
                LineKind::Meta
            } else {
                LineKind::User
            };
            event(kind, ts, obj)
        }
        _ => event(LineKind::Other, ts, obj),
    })
}

/// `claude_session_id`'s transcript under the folder the CLI names after `cwd`.
pub fn derive_transcript_path(home: &str, cwd: &str, claude_session_id: &str) -> String {
    let encoded: String = cwd
        .chars()
        .flat_map(|c| {
            let (c, n) = if c.is_ascii_alphanumeric() { (c, 1) } else { ('-', c.len_utf16()) };
            std::iter::repeat_n(c, n)
        })
        .collect();
    format!("{home}/.claude/projects/{encoded}/{claude_session_id}.jsonl")
}

/// `splitJsonlChunk`: the complete lines, and the partial last one.
pub fn split_jsonl_chunk(chunk: &str) -> (Vec<&str>, &str) {
    match chunk.rsplit_once('\n') {
        Some((head, rest)) => (head.split('\n').filter(|l| !l.is_empty()).collect(), rest),
        None => (Vec::new(), chunk),
    }
}

fn detect_approval(hook: &Value) -> bool {
    if hook.get("permission_request").is_some_and(truthy) {
        return true;
    }
    let title = hook.get("title").and_then(Value::as_str).unwrap_or("").to_lowercase();
    ["permission", "approval", "approve"].iter().any(|w| title.contains(w))
}

fn approval_kind(hook: &Value) -> Result<&'static str, crate::api::Error> {
    let kind = match hook.get("permission_request").and_then(|p| p.get("kind")).filter(|k| truthy(k)) {
        None => String::new(),
        Some(Value::String(s)) => s.to_lowercase(),
        Some(_) => return Err(crate::api::Error("(hook.permission_request?.kind || \"\").toLowerCase is not a function".into())),
    };
    for known in ["plan", "edit", "bash"] {
        if kind == known {
            return Ok(known);
        }
    }
    let title = hook.get("title").and_then(Value::as_str).unwrap_or("").to_lowercase();
    Ok(if title.contains("plan") {
        "plan"
    } else if title.contains("edit") || title.contains("write") {
        "edit"
    } else if title.contains("bash") || title.contains("command") {
        "bash"
    } else {
        "other"
    })
}

fn approval_prompt(hook: &Value) -> String {
    if let Some(p) = hook.get("permission_request").and_then(|p| p.get("prompt")).filter(|p| truthy(p)) {
        return jsval::string(Some(p));
    }
    ["message", "title"]
        .iter()
        .find_map(|k| hook.get(*k).and_then(Value::as_str))
        .unwrap_or("Approval requested")
        .to_string()
}
