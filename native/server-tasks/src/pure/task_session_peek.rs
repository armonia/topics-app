//! `shared/task-session-peek.ts`: the last lines of the session of a card.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::js_text::{head, trim};

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PeekTask {
    pub assigned_topic_id: Option<String>,
    pub dispatch_state: Option<String>,
    pub in_progress_at: Option<String>,
    pub agent_tokens: Option<f64>,
    pub agent_cost_cents: Option<f64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct PeekMessage {
    pub content: String,
    pub timestamp: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PeekStream {
    pub content: String,
    pub started_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskSessionPeek {
    pub state: String,
    pub since: Option<String>,
    pub lines: Vec<String>,
    pub tool: Option<String>,
    pub tokens: Option<f64>,
    pub cost_cents: Option<f64>,
}

pub fn select_task_session_peek(task: &PeekTask, messages: &[PeekMessage], tool: Option<&str>, stream: Option<&PeekStream>) -> Option<TaskSessionPeek> {
    task.assigned_topic_id.as_deref().filter(|t| !t.is_empty())?;
    let latest = messages.last();
    let content = stream.map(|s| s.content.as_str()).or_else(|| latest.map(|m| m.content.as_str())).unwrap_or("");
    let nonzero = |n: Option<f64>| n.filter(|n| *n != 0.0);
    Some(TaskSessionPeek {
        state: task.dispatch_state.clone().unwrap_or_else(|| "unknown".into()),
        since: stream
            .map(|s| s.started_at.clone())
            .or_else(|| task.in_progress_at.clone())
            .or_else(|| latest.and_then(|m| m.timestamp.clone())),
        lines: last_message_lines(content, 3),
        tool: tool.map(Into::into),
        tokens: nonzero(task.agent_tokens),
        cost_cents: nonzero(task.agent_cost_cents),
    })
}

/// The last `limit` lines that say something; zero keeps them all, as
/// `slice(-0)` does.
pub fn last_message_lines(content: &str, limit: i64) -> Vec<String> {
    let all: Vec<&str> = content.split('\n').map(trim).filter(|l| !l.is_empty()).collect();
    let limit = usize::try_from(limit).unwrap_or(0);
    let from = if limit == 0 { 0 } else { all.len().saturating_sub(limit) };
    all[from..].iter().map(|l| head(l, 240)).collect()
}

/// The part of the peek only the machine running the card knows: `doing` in its run report.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TaskSessionDoing {
    pub tool: Option<String>,
    pub lines: Vec<String>,
    pub since: Option<String>,
}

/// `doing` as it came over the wire, cut like the local peek; `None` when the sender says nothing.
pub fn read_task_session_doing(raw: &Value) -> Option<TaskSessionDoing> {
    let d = raw.as_object()?;
    let text = |key: &str| d.get(key).and_then(Value::as_str).filter(|s| !s.is_empty());
    let lines: Vec<&str> = d.get("lines").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    Some(TaskSessionDoing {
        tool: text("tool").map(|t| head(t, 240)),
        lines: last_message_lines(&lines.join("\n"), 3),
        since: text("since").map(Into::into),
    })
}

/// The peek of a card running elsewhere: same shape, state and spend from the card held here.
pub fn remote_session_peek(task: &PeekTask, raw: &Value) -> Option<TaskSessionPeek> {
    let doing = read_task_session_doing(raw)?;
    // There is no chat here: the id only says there is a session to speak of.
    let task = PeekTask { assigned_topic_id: Some("remote".into()), in_progress_at: doing.since.clone().or_else(|| task.in_progress_at.clone()), ..task.clone() };
    let said = PeekMessage { content: doing.lines.join("\n"), timestamp: None };
    select_task_session_peek(&task, &[said], doing.tool.as_deref(), None)
}
