//! `task-dispatcher-usage.ts`: the monotonic token ledger of a card, the live
//! per-turn ticker, the triage markers and the machine-block note of a wait.

use std::cell::RefCell;
use std::rc::Rc;

use indexmap::IndexMap;
use serde_json::{json, Value};

use crate::api::Task;
use crate::engine::Engine;
use crate::launch::{num, put};
use crate::spend_cap::{book_session_cost, SessionLedger};
use crate::support::{self, RESUME_WAIT_OPENINGS};
use crate::types::{text, FrameMark, LiveTurn, SessionUsage, TaskExt, TaskLedger};

/// How long a question taken up after a restart holds the clock without its panel being back.
const ASK_BUFFER_TTL_MS: i64 = 2 * 60 * 1000;

#[derive(Default)]
pub struct UsageState {
    /// What holds each card's clock, by source: a question and a freeze can
    /// overlap. In memory on purpose: after a restart a freeze is gone, and a
    /// question is taken up again from the card.
    holds: RefCell<IndexMap<String, IndexMap<String, String>>>,
    /// Questions taken up after a restart: `(session, source, until)`.
    adopted: RefCell<IndexMap<String, (String, String, i64)>>,
}

fn field(value: &Value, key: &str) -> f64 {
    value.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

impl Engine {
    /// What the session consumed so far, `None` when it could not be READ: an
    /// anchor taken on a fake zero counts the same tokens twice.
    pub fn session_usage(self: &Rc<Self>, session_key: &str) -> Option<SessionUsage> {
        self.ports.get_session_usage(session_key)?.ok().filter(|u| !u.is_null())
    }

    pub fn forget_usage(self: &Rc<Self>, task_id: &str) {
        self.core.usage_ledgers.borrow_mut().shift_remove(task_id);
    }

    /// The session's row, created when missing: only from a successful reading.
    fn usage_row(self: &Rc<Self>, task_id: &str, session_key: &str, reading: &SessionUsage, model: Option<&str>) -> bool {
        if !self.core.usage_ledgers.borrow().contains_key(task_id) {
            let Ok(Some(found)) = self.ports.get(task_id, None) else { return false };
            let Some(task) = found.get("task").filter(|t| !t.is_null()) else { return false };
            let ledger = TaskLedger {
                base: field(task, "agentTokens"),
                base_cache_read: field(task, "agentCacheReadTokens"),
                base_cents: field(task, "agentCostCents"),
                sessions: Default::default(),
            };
            self.core.usage_ledgers.borrow_mut().insert(task_id.to_string(), ledger);
        }
        let known = self.core.usage_ledgers.borrow().get(task_id).is_some_and(|l| l.sessions.contains_key(session_key));
        if !known {
            // The model written on the card, when the path carries none.
            let model = model.map(str::to_string).or_else(|| self.ports.get(task_id, None).ok().flatten().and_then(|f| f.get("task").and_then(|t| t.model()).map(str::to_string)));
            let row = json!({ "offset": reading, "tokens": 0, "cacheRead": 0, "costCents": 0, "unpricedCostTokens": 0, "model": model });
            if let Some(ledger) = self.core.usage_ledgers.borrow_mut().get_mut(task_id) {
                ledger.sessions.insert(session_key.to_string(), row);
            }
        } else if let Some(model) = model.filter(|m| !m.is_empty()) {
            // A hole gets filled, nothing gets overwritten.
            if let Some(row) = self.core.usage_ledgers.borrow_mut().get_mut(task_id).and_then(|l| l.sessions.get_mut(session_key)) {
                if text(row, "model").is_none() {
                    put(row, "model", Some(model));
                }
            }
        }
        true
    }

    /// Anchors the session at the START of the turn and returns that reading.
    pub fn anchor_usage(self: &Rc<Self>, task_id: &str, session_key: &str, model: Option<&str>) -> Option<SessionUsage> {
        if session_key.is_empty() {
            return None;
        }
        let reading = self.session_usage(session_key)?;
        self.usage_row(task_id, session_key, &reading, model);
        Some(reading)
    }

    /// Brings the card to the total that can be computed now: an absolute floor,
    /// so booking twice does not count twice.
    pub fn book_usage_floor(self: &Rc<Self>, task_id: &str, session_key: &str, model: Option<&str>) {
        if session_key.is_empty() {
            return;
        }
        let Some(reading) = self.session_usage(session_key) else { return };
        if !self.usage_row(task_id, session_key, &reading, model) {
            return;
        }
        let Some(mut row) = self.core.usage_ledgers.borrow().get(task_id).and_then(|l| l.sessions.get(session_key).cloned()) else { return };
        let Ok(mut session) = serde_json::from_value::<SessionLedger>(row.clone()) else { return };
        let Ok(now) = serde_json::from_value(reading.clone()) else { return };
        let offset = row.get("offset").cloned().unwrap_or(Value::Null);
        session.tokens = session.tokens.max(field(&reading, "billableTokens") - field(&offset, "billableTokens"));
        session.cache_read = session.cache_read.max(field(&reading, "cacheReadTokens") - field(&offset, "cacheReadTokens"));
        book_session_cost(&*self.ports, &mut session, &now);
        for (key, value) in [("tokens", session.tokens), ("cacheRead", session.cache_read), ("costCents", session.cost_cents), ("unpricedCostTokens", session.unpriced_cost_tokens)] {
            put(&mut row, key, Some(num(value)));
        }
        let totals = {
            let mut ledgers = self.core.usage_ledgers.borrow_mut();
            let Some(ledger) = ledgers.get_mut(task_id) else { return };
            ledger.sessions.insert(session_key.to_string(), row);
            let sum = |key: &str, base: f64| ledger.sessions.values().fold(base, |total, r| total + field(r, key));
            json!({
                "taskId": task_id,
                "tokens": num(sum("tokens", ledger.base)),
                "cacheReadTokens": num(sum("cacheRead", ledger.base_cache_read)),
                "costCents": num(sum("costCents", ledger.base_cents)),
                "unpricedCostTokens": num(sum("unpricedCostTokens", 0.0)),
            })
        };
        // Metrics never break the loop.
        if let Ok(card) = self.ports.raise_agent_usage(totals) {
            self.emit(&card);
        }
    }

    fn tell(self: &Rc<Self>, card: crate::ports::PortResult<Option<Value>>, what: &str, task_id: &str) {
        match card {
            Ok(Some(card)) => self.emit(&card),
            Ok(None) => {}
            Err(err) => self.log_error(&format!("work clock of {task_id} not {what}"), &err),
        }
    }

    fn forget_holds(self: &Rc<Self>, task_id: &str) {
        self.usage.holds.borrow_mut().shift_remove(task_id);
        self.usage.adopted.borrow_mut().shift_remove(task_id);
    }

    pub fn start_work(self: &Rc<Self>, task_id: &str) {
        self.forget_holds(task_id);
        self.tell(self.ports.start_work(task_id, "next-turn"), "started", task_id);
    }

    pub fn stop_work(self: &Rc<Self>, task_id: &str) {
        self.forget_holds(task_id);
        self.tell(self.ports.stop_work(task_id, None), "stopped", task_id);
    }

    /// `source` holds the card's clock (`question`, `permission`, `load`). Nothing on a card with no run in flight.
    pub fn hold_work(self: &Rc<Self>, task_id: &str, source: &str, reason: &str) {
        if !self.core.in_flight.borrow().contains_key(task_id) {
            return;
        }
        let holding = {
            let mut holds = self.usage.holds.borrow_mut();
            let held = holds.entry(task_id.to_string()).or_default();
            held.insert(source.to_string(), reason.to_string());
            held.len()
        };
        if holding == 1 {
            self.tell(self.ports.hold_work(task_id, reason), "held", task_id);
        }
    }

    /// The clock goes on only when the last source is gone.
    pub fn release_work(self: &Rc<Self>, task_id: &str, source: &str) {
        let reason = {
            let mut holds = self.usage.holds.borrow_mut();
            let Some(held) = holds.get_mut(task_id) else { return };
            let Some(reason) = held.shift_remove(source) else { return };
            if !held.is_empty() {
                return;
            }
            reason
        };
        self.forget_holds(task_id);
        let why = if reason == "load" { "load" } else { "answered" };
        self.tell(self.ports.start_work(task_id, why), "resumed", task_id);
    }

    /// The turn goes on across the restart, its question too: the bridge asks
    /// again within its grace. True = the clock stays stopped.
    fn adopt_hold(self: &Rc<Self>, task: &Task, session_key: &str) -> bool {
        let reason = task.get("workHeld").and_then(|h| h.get("reason")).and_then(Value::as_str);
        let (source, reason) = match reason {
            Some(r @ "question") => (format!("ask:{session_key}"), r),
            Some(r @ "permission") => (format!("permission:{session_key}"), r),
            _ => return false,
        };
        let task_id = task.id().to_string();
        self.usage.holds.borrow_mut().insert(task_id.clone(), IndexMap::from([(source.clone(), reason.to_string())]));
        let until = self.clock() + ASK_BUFFER_TTL_MS;
        self.usage.adopted.borrow_mut().insert(task_id, (session_key.to_string(), source, until));
        true
    }

    /// Each pass: book the open stretches, and stop the clocks no run owns any more.
    pub fn keep_work(self: &Rc<Self>) {
        // `cpu:<pid>` and `swap:<pid>` are the two freezers'.
        let dead: Vec<(String, String)> = self
            .usage
            .holds
            .borrow()
            .iter()
            .flat_map(|(task, held)| held.keys().map(move |source| (task.clone(), source.clone())))
            .filter(|(_, source)| {
                let pid = source.strip_prefix("cpu:").or_else(|| source.strip_prefix("swap:")).and_then(|p| p.parse::<i64>().ok());
                pid.is_some_and(|pid| pid != 0 && !self.ports.process_alive(pid))
            })
            .collect();
        for (task_id, source) in dead {
            self.release_work(&task_id, &source);
        }
        let now = self.clock();
        let expired: Vec<(String, String)> = self
            .usage
            .adopted
            .borrow()
            .iter()
            .filter(|(_, (session, _, until))| now > *until && !self.ports.is_human_hold(session))
            .map(|(task, (_, source, _))| (task.clone(), source.clone()))
            .collect();
        for (task_id, source) in expired {
            self.release_work(&task_id, &source);
        }
        let local: Vec<String> = self.core.in_flight.borrow().iter().filter(|(_, s)| s.node.is_none()).map(|(id, _)| id.clone()).collect();
        for task_id in local {
            self.tell(self.ports.book_work(&task_id, false), "booked", &task_id);
        }
        // Two servers can share the database during a switch: the one that stepped down does not know the runs of the other.
        if !self.ports.is_active() {
            return;
        }
        let running: Vec<String> = self.core.in_flight.borrow().keys().cloned().collect();
        match self.ports.stop_forgotten_work(&running) {
            Ok(cards) => {
                for card in cards {
                    self.usage.holds.borrow_mut().shift_remove(card.id());
                    self.emit(&card);
                }
            }
            Err(err) => self.log_error("work clocks not kept", &err),
        }
    }

    /// The agent's marks on the card: its comments and its subtasks.
    fn framing_snapshot(self: &Rc<Self>, task_id: &str) -> Option<FrameMark> {
        let mark = self.ports.framing_mark(task_id).ok().flatten().filter(|m| !m.is_null())?;
        Some(FrameMark {
            text: mark.get("text").and_then(Value::as_str).unwrap_or("").to_string(),
            priority_auto: mark.get("priorityAuto").and_then(Value::as_bool).unwrap_or(false),
            marks: mark.get("marks").and_then(Value::as_i64).unwrap_or(0),
        })
    }

    /// True while the card is still the one it started as. Unreadable changes nothing.
    fn still_triaging(self: &Rc<Self>, task_id: &str, from: &FrameMark) -> bool {
        self.framing_snapshot(task_id).is_none_or(|now| now.text == from.text && now.priority_auto == from.priority_auto && now.marks <= from.marks)
    }

    /// The running tool of a session as the card prints it.
    fn live_tool(self: &Rc<Self>, session_key: &str) -> Value {
        let Some(activity) = self.ports.session_activity(session_key) else { return Value::Null };
        let Some(name) = text(&activity, "name") else { return Value::Null };
        let input = support::summarize_tool_input(name, activity.get("input").unwrap_or(&Value::Null));
        json!({ "name": name, "input": input, "since": activity.get("since") })
    }

    fn broadcast_live_usage(self: &Rc<Self>) {
        let turns: Vec<(String, LiveTurn)> = self.core.live_turns.borrow().iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        for (task_id, turn) in turns {
            // Without an anchor or a reading the preview stays at the base.
            let mut live = turn.base_tokens;
            if let (Some(now), Some(then)) = (self.session_usage(&turn.session_key), &turn.usage0) {
                live += (field(&now, "billableTokens") - field(then, "billableTokens")).max(0.0);
            }
            let mut triage = turn.triage;
            if triage && turn.frame.as_ref().is_some_and(|f| !self.still_triaging(&task_id, f)) {
                triage = false;
                if let Some(live) = self.core.live_turns.borrow_mut().get_mut(&task_id) {
                    live.triage = false;
                }
            }
            // The time comes off the card's own clock, the one the countdown reads.
            let clock = self.ports.work_clock_of(&task_id).ok().flatten();
            let since = clock.as_ref().and_then(|c| c["sinceMs"].as_i64());
            let mut message = json!({ "type": "task:usage-live", "projectId": turn.project_id, "taskId": task_id });
            if clock.as_ref().is_some_and(|c| c["held"] == true) {
                put(&mut message, "held", Some(Value::Bool(true)));
            }
            put(&mut message, "turnStartedAt", Some(json!(since.unwrap_or(turn.turn_started_at))));
            put(&mut message, "baseMs", Some(clock.map_or_else(|| num(turn.base_ms), |c| c["bookedMs"].clone())));
            put(&mut message, "liveTokens", Some(num(live)));
            put(&mut message, "model", Some(json!(turn.model)));
            put(&mut message, "triage", Some(Value::Bool(triage)));
            put(&mut message, "lastTool", Some(self.live_tool(&turn.session_key)));
            self.ports.broadcast(message);
        }
    }

    /// The wait before a retry, told to the card as it happens. `wait` is
    /// `{ at, attempt, cap, free, end }`.
    pub fn broadcast_retry_wait(self: &Rc<Self>, task: &Task, wait: &Value) {
        let end = wait.get("end").cloned().unwrap_or(Value::Null);
        let mut retry = json!({ "reason": self.ports.describe_turn_end(&end), "detail": end.get("detail") });
        for key in ["at", "attempt", "cap", "free"] {
            put(&mut retry, key, wait.get(key).cloned());
        }
        self.ports.broadcast(json!({
            "type": "task:usage-live", "projectId": task.get("projectId"), "taskId": task.get("id"),
            "turnStartedAt": self.clock(), "baseMs": num(field(task, "agentMs")), "liveTokens": num(field(task, "agentTokens")),
            "model": task.model(),
            "retry": retry,
        }));
    }

    /// `(key, reason)`.
    pub fn current_machine_block(self: &Rc<Self>) -> Option<(String, String)> {
        let floor = self.admission_verdict_now();
        if let Some(reason) = text(&floor, "reason") {
            let kind = floor.get("kind").and_then(Value::as_str).unwrap_or("undefined");
            return Some((format!("resources:{kind}"), reason.to_string()));
        }
        if let Some(day) = self.spend_day_block().filter(|d| !d.is_empty()) {
            return Some(("spend".into(), self.ports.day_spend_sentence(&day)));
        }
        self.pressure_block().filter(|p| !p.is_empty()).map(|p| ("pressure".into(), p))
    }

    pub fn note_current_machine_block(self: &Rc<Self>, task: &Task, block: &(String, String)) {
        if self.core.floor_held_noted.borrow().get(task.id()) == Some(&block.0) {
            return;
        }
        self.core.floor_held_noted.borrow_mut().insert(task.id().to_string(), block.0.clone());
        self.queue_chip(task, None);
        // The task may have moved.
        let _ = self.ports.add_comment(json!({
            "taskId": task.id(), "author": "system", "kind": "service", "content": block.1,
            "replaces": RESUME_WAIT_OPENINGS, "once": true,
        }));
    }

    /// `adopted`: a turn of the previous process, whose question still holds its clock.
    pub fn start_live_turn(self: &Rc<Self>, task: &Task, session_key: &str, t0: i64, usage0: Option<SessionUsage>, model: Option<&str>, adopted: bool) {
        let frame = if field(task, "agentMs") == 0.0 { self.framing_snapshot(task.id()) } else { None };
        let turn = LiveTurn {
            project_id: task.project_id().to_string(),
            session_key: session_key.to_string(),
            turn_started_at: t0,
            base_ms: field(task, "agentMs"),
            base_tokens: field(task, "agentTokens"),
            usage0,
            model: model.map(str::to_string),
            triage: frame.is_some(),
            frame,
        };
        self.core.live_turns.borrow_mut().insert(task.id().to_string(), turn);
        if !adopted || !self.adopt_hold(task, session_key) {
            self.start_work(task.id());
        }
        if self.core.shared.borrow().usage_ticker.is_none() {
            let ticker = self.set_interval(self.ports.usage_tick_ms(), |engine| engine.broadcast_live_usage());
            self.core.shared.borrow_mut().usage_ticker = Some(ticker);
        }
        self.broadcast_live_usage();
    }

    pub fn end_live_turn(self: &Rc<Self>, task_id: &str) {
        let turn = self.core.live_turns.borrow_mut().shift_remove(task_id);
        self.stop_work(task_id);
        if self.core.live_turns.borrow().is_empty() {
            let ticker = self.core.shared.borrow_mut().usage_ticker.take();
            drop(ticker);
        }
        // The chip stays `working` across a retry: the end is told on this event.
        let Some(turn) = turn else { return };
        self.ports.broadcast(json!({
            "type": "task:usage-live", "projectId": turn.project_id, "taskId": task_id,
            "turnStartedAt": turn.turn_started_at, "baseMs": num(turn.base_ms), "liveTokens": num(turn.base_tokens), "model": turn.model,
            "ended": true,
        }));
    }
}
