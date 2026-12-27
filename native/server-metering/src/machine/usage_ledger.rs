//! What the dispatcher books on a card while its agent works
//! (`server/services/task-dispatcher-usage.ts`). `tasks` is written by its
//! owner, through the port.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use topics_server_core::command_preview::command_preview;

use super::ports::UsageLedgerHost;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionUsage {
    pub billable_tokens: f64,
    pub cache_read_tokens: f64,
    /// The cost fields the spend cap reads.
    #[serde(flatten)]
    pub rest: serde_json::Map<String, Value>,
}

/// What one session added to a card.
#[derive(Debug, Clone)]
pub struct SessionLedger {
    /// The reading when the session was first seen.
    pub offset: SessionUsage,
    pub tokens: f64,
    pub cache_read: f64,
    pub cost_cents: f64,
    pub unpriced_cost_tokens: f64,
    pub model: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskSnapshot {
    pub id: String,
    pub project_id: Option<String>,
    pub agent_tokens: Option<f64>,
    pub agent_cache_read_tokens: Option<f64>,
    pub agent_cost_cents: Option<f64>,
    pub agent_ms: Option<f64>,
    pub model: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct TurnEnd {
    pub detail: Option<String>,
    #[serde(flatten)]
    pub rest: serde_json::Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RetryWait {
    pub at: f64,
    pub attempt: f64,
    pub cap: f64,
    pub free: bool,
}

struct Base {
    tokens: f64,
    cache_read: f64,
    cents: f64,
    /// In first-seen order.
    sessions: Vec<(String, SessionLedger)>,
}

#[derive(Clone)]
struct LiveTurn {
    project_id: Option<String>,
    session_key: String,
    turn_started_at: f64,
    base_ms: f64,
    base_tokens: f64,
    usage0: Option<SessionUsage>,
    model: Option<String>,
    triage: bool,
    frame: Option<(String, bool, f64)>,
}

impl LiveTurn {
    fn frame_json(&self, task_id: &str) -> Value {
        json!({
            "type": "task:usage-live", "projectId": self.project_id, "taskId": task_id,
            "turnStartedAt": self.turn_started_at, "baseMs": self.base_ms,
        })
    }
}

pub struct UsageLedger<H> {
    pub host: H,
    ledgers: HashMap<String, Base>,
    /// In the order the turns started.
    live: Vec<(String, LiveTurn)>,
    held_noted: HashMap<String, String>,
}

impl<H: UsageLedgerHost> UsageLedger<H> {
    pub fn new(host: H) -> Self {
        Self { host, ledgers: HashMap::new(), live: Vec::new(), held_noted: HashMap::new() }
    }

    /// While true, the owner calls [`UsageLedger::broadcast_live`] every four seconds.
    pub fn ticking(&self) -> bool {
        !self.live.is_empty()
    }

    pub fn forget(&mut self, task_id: &str) {
        self.ledgers.remove(task_id);
    }

    /// The row of one session, created at its first reading.
    fn row(&mut self, task_id: &str, session_key: &str, reading: &SessionUsage, model: Option<&str>) -> Option<usize> {
        if !self.ledgers.contains_key(task_id) {
            let task = self.host.task(task_id)?;
            let base = Base {
                tokens: task.agent_tokens.unwrap_or(0.0),
                cache_read: task.agent_cache_read_tokens.unwrap_or(0.0),
                cents: task.agent_cost_cents.unwrap_or(0.0),
                sessions: Vec::new(),
            };
            self.ledgers.insert(task_id.to_string(), base);
        }
        let model = model.map(str::to_string);
        let known = self.ledgers.get(task_id)?.sessions.iter().position(|(k, _)| k == session_key);
        match known {
            Some(at) => {
                let row = &mut self.ledgers.get_mut(task_id)?.sessions.get_mut(at)?.1;
                if row.model.as_deref().unwrap_or("").is_empty() && model.as_deref().is_some_and(|m| !m.is_empty()) {
                    row.model = model;
                }
                Some(at)
            }
            None => {
                let model = model.or_else(|| self.host.task(task_id).and_then(|t| t.model));
                let row = SessionLedger { offset: reading.clone(), tokens: 0.0, cache_read: 0.0, cost_cents: 0.0, unpriced_cost_tokens: 0.0, model };
                let sessions = &mut self.ledgers.get_mut(task_id)?.sessions;
                sessions.push((session_key.to_string(), row));
                Some(sessions.len() - 1)
            }
        }
    }

    pub fn anchor(&mut self, task_id: &str, session_key: &str, model: Option<&str>) -> Option<SessionUsage> {
        if session_key.is_empty() {
            return None;
        }
        let reading = self.host.session_usage(session_key)?;
        self.row(task_id, session_key, &reading, model);
        Some(reading)
    }

    pub fn book_floor(&mut self, task_id: &str, session_key: &str, model: Option<&str>) {
        if session_key.is_empty() {
            return;
        }
        let Some(reading) = self.host.session_usage(session_key) else { return };
        let Some(at) = self.row(task_id, session_key, &reading, model) else { return };
        let Some(base) = self.ledgers.get_mut(task_id) else { return };
        let Some((_, row)) = base.sessions.get_mut(at) else { return };
        row.tokens = row.tokens.max(reading.billable_tokens - row.offset.billable_tokens);
        row.cache_read = row.cache_read.max(reading.cache_read_tokens - row.offset.cache_read_tokens);
        self.host.book_session_cost(row, &reading);
        let (mut tokens, mut cache_read, mut cents, mut unpriced) = (base.tokens, base.cache_read, base.cents, 0.0);
        for (_, row) in &base.sessions {
            tokens += row.tokens;
            cache_read += row.cache_read;
            cents += row.cost_cents;
            unpriced += row.unpriced_cost_tokens;
        }
        // Metrics never break the loop.
        let _ = self.host.raise_agent_usage(task_id, tokens, cache_read, cents, unpriced);
    }

    pub fn record_turn_ms(&mut self, task_id: &str, started_at: f64) {
        let _ = self.host.record_agent_ms(task_id, self.host.now_ms() - started_at);
    }

    fn still_triaging(&self, task_id: &str, from: &(String, bool, f64)) -> bool {
        match self.host.framing_mark(task_id) {
            None => true,
            Some(now) => now.0 == from.0 && now.1 == from.1 && now.2 <= from.2,
        }
    }

    fn live_tool(&self, session_key: &str) -> Value {
        match self.host.session_activity(session_key).filter(|(name, _, _)| !name.is_empty()) {
            None => Value::Null,
            Some((name, input, since)) => {
                let line = command_preview(&input).or_else(|| self.host.summarize_tool_input(&name, &input));
                json!({ "name": name, "input": line, "since": since })
            }
        }
    }

    pub fn broadcast_live(&mut self) {
        for index in 0..self.live.len() {
            let Some((task_id, mut turn)) = self.live.get(index).cloned() else { break };
            let mut live_tokens = turn.base_tokens;
            if let (Some(now), Some(first)) = (self.host.session_usage(&turn.session_key), &turn.usage0) {
                live_tokens = turn.base_tokens + (now.billable_tokens - first.billable_tokens).max(0.0);
            }
            if turn.triage && turn.frame.as_ref().is_some_and(|frame| !self.still_triaging(&task_id, frame)) {
                turn.triage = false;
                if let Some((_, stored)) = self.live.get_mut(index) {
                    stored.triage = false;
                }
            }
            let mut frame = turn.frame_json(&task_id);
            if let Value::Object(map) = &mut frame {
                map.insert("liveTokens".into(), live_tokens.into());
                map.insert("model".into(), json!(turn.model));
                map.insert("triage".into(), turn.triage.into());
                map.insert("lastTool".into(), self.live_tool(&turn.session_key));
            }
            self.host.broadcast(frame);
        }
    }

    pub fn broadcast_retry_wait(&mut self, task: &TaskSnapshot, wait: &RetryWait, end: &TurnEnd) {
        self.host.broadcast(json!({
            "type": "task:usage-live", "projectId": task.project_id, "taskId": task.id,
            "turnStartedAt": self.host.now_ms(), "baseMs": task.agent_ms.unwrap_or(0.0), "liveTokens": task.agent_tokens.unwrap_or(0.0),
            "model": task.model,
            "retry": {
                "at": wait.at, "attempt": wait.attempt, "cap": wait.cap, "free": wait.free,
                "reason": self.host.describe_turn_end(end), "detail": end.detail,
            },
        }));
    }

    /// `(key, reason)` of what holds every card now.
    pub fn current_machine_block(&self) -> Option<(String, String)> {
        if let Some((kind, reason)) = self.host.admission_block() {
            if !reason.is_empty() {
                return Some((format!("resources:{kind}"), reason));
            }
        }
        if let Some(sentence) = self.host.day_spend_block_sentence() {
            return Some(("spend".into(), sentence));
        }
        self.host.pressure_block().filter(|p| !p.is_empty()).map(|p| ("pressure".into(), p))
    }

    pub fn note_machine_block(&mut self, task_id: &str, key: &str, reason: &str) {
        if self.held_noted.get(task_id).is_some_and(|k| k == key) {
            return;
        }
        self.held_noted.insert(task_id.to_string(), key.to_string());
        self.host.queue_chip(task_id);
        let _ = self.host.add_wait_comment(task_id, reason);
    }

    pub fn start_live_turn(&mut self, task: &TaskSnapshot, session_key: &str, started_at: f64, usage0: Option<SessionUsage>, model: Option<String>) {
        let base_ms = task.agent_ms.unwrap_or(0.0);
        let frame = if base_ms == 0.0 { self.host.framing_mark(&task.id) } else { None };
        let turn = LiveTurn {
            project_id: task.project_id.clone(),
            session_key: session_key.to_string(),
            turn_started_at: started_at,
            base_ms,
            base_tokens: task.agent_tokens.unwrap_or(0.0),
            usage0,
            model,
            triage: frame.is_some(),
            frame,
        };
        match self.live.iter_mut().find(|(id, _)| *id == task.id) {
            Some(slot) => slot.1 = turn,
            None => self.live.push((task.id.clone(), turn)),
        }
        self.broadcast_live();
    }

    pub fn end_live_turn(&mut self, task_id: &str) {
        let Some(at) = self.live.iter().position(|(id, _)| id == task_id) else { return };
        let (_, turn) = self.live.remove(at);
        let mut frame = turn.frame_json(task_id);
        if let Value::Object(map) = &mut frame {
            map.insert("liveTokens".into(), turn.base_tokens.into());
            map.insert("model".into(), json!(turn.model));
            map.insert("ended".into(), true.into());
        }
        self.host.broadcast(frame);
    }
}
