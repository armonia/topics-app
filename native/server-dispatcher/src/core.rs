//! `task-dispatcher-core.ts`: the small config helpers every part reads. The
//! shared maps are in `state.rs`.

use std::rc::Rc;

use serde_json::{json, Value};

use crate::api::{NightStatus, Task};
use crate::engine::Engine;
use crate::ports::{PortError, PortResult};
use crate::support::{dispatcher_log_line, DEFAULT_RETRY_CAP};
use crate::types::text;

impl Engine {
    /// `deps.now?.() ?? Date.now()`.
    pub fn clock(self: &Rc<Self>) -> i64 {
        self.ports.now_ms()
    }

    /// The dispatcher's `log(message)`.
    pub fn log(self: &Rc<Self>, message: &str) {
        self.ports.log(&dispatcher_log_line(message), None);
    }

    pub fn log_error(self: &Rc<Self>, message: &str, error: &PortError) {
        self.ports.log(&dispatcher_log_line(message), Some(&error.message));
    }

    /// The night mode of a board, computed once: the tick's gate and the
    /// settings card read the same line. Reads only.
    pub fn evaluate_night(self: &Rc<Self>, settings: &Value) -> NightEvaluation {
        let capacity = self.ports.capacity();
        let field = |key: &str| capacity.as_ref().and_then(|c| c.get(key)).and_then(Value::as_f64);
        let load1 = field("load1").unwrap_or(0.0);
        let cores = field("cores").unwrap_or(1.0);
        let busy_sessions = self.ports.human_sessions_live().unwrap_or(0);
        let now = self.clock();
        let started_at = text(settings, "nightModeStartedAt").and_then(parse_iso);
        let until = text(settings, "nightModeUntil");
        let enabled = settings.get("nightMode").is_some_and(|v| v.as_bool().unwrap_or(!v.is_null()));
        let decision = self.ports.decide_night(json!({
            "enabled": enabled,
            "untilHHMM": until,
            "startedAt": started_at,
            "now": now,
            "load1": load1,
            "cores": cores,
            "busySessions": busy_sessions,
        }));
        let deadline = until.and_then(|hhmm| self.ports.deadline_from(started_at.unwrap_or(now), hhmm));
        NightEvaluation { decision, load1, cores, busy_sessions, ends_in_ms: deadline.map(|d| (d - now).max(0)) }
    }

    pub fn retry_cap(self: &Rc<Self>, project_id: &str) -> u32 {
        match self.ports.get_board_settings(project_id) {
            Ok(settings) => settings.get("dispatchRetryCap").and_then(Value::as_u64).map_or(DEFAULT_RETRY_CAP, |n| n as u32),
            Err(_) => DEFAULT_RETRY_CAP,
        }
    }

    pub fn backoff_ms(self: &Rc<Self>, project_id: &str) -> u64 {
        if let Some(ms) = self.ports.retry_backoff_ms() {
            return ms;
        }
        match self.ports.get_board_settings(project_id) {
            Ok(settings) => (settings.get("dispatchRetryBackoffS").and_then(Value::as_f64).unwrap_or(0.0) * 1000.0) as u64,
            Err(_) => 60_000,
        }
    }

    /// An ordinary owner run, a delegated one, or a marked run that failed closed.
    pub fn delegated_policy(self: &Rc<Self>, task: &Task) -> Delegation {
        let task_id = task.get("id").and_then(Value::as_str).unwrap_or("");
        let capability = text(task, "delegatedStartCapabilityId");
        if let Some(policy) = self.ports.delegated_policy_for_task(task_id).filter(|p| !p.is_null()) {
            return match capability {
                Some(wanted) if policy.get("id").and_then(Value::as_str) != Some(wanted) => Delegation::Invalid,
                _ => Delegation::Policy(policy),
            };
        }
        let bound_on_node = self.ports.is_delegated_task(task_id).is_some_and(|bound| bound.unwrap_or(true));
        if capability.is_some() || bound_on_node {
            Delegation::Invalid
        } else {
            Delegation::Owner
        }
    }

    pub fn attempt_cap(self: &Rc<Self>, task: &Task) -> u32 {
        match self.delegated_policy(task) {
            Delegation::Policy(_) => 1,
            _ => self.retry_cap(task.get("projectId").and_then(Value::as_str).unwrap_or("")),
        }
    }

    /// `phase` is `dispatch`, `resume`, `cancelled`, `completed` or `failed`.
    /// An audit that fails never opens authority.
    pub fn record_delegated(self: &Rc<Self>, task_id: &str, phase: &str, execution_session_id: Option<&str>, outcome: Option<&str>) {
        let mut input = json!({ "taskId": task_id, "phase": phase });
        if let Some(object) = input.as_object_mut() {
            if let Some(id) = execution_session_id {
                object.insert("executionSessionId".into(), id.into());
            }
            if let Some(outcome) = outcome {
                object.insert("outcome".into(), outcome.into());
            }
        }
        let _ = self.ports.record_delegated_phase(input);
    }

    /// The persisted deadline of a delegated phase; `None` for an ordinary run.
    pub fn begin_delegated(self: &Rc<Self>, task: &Task, phase: &str, execution_session_id: Option<&str>) -> PortResult<Option<i64>> {
        match self.delegated_policy(task) {
            Delegation::Owner => return Ok(None),
            Delegation::Invalid => return Err(PortError::new("delegated_authority_invalid")),
            Delegation::Policy(_) => {}
        }
        let mut input = json!({ "taskId": task.get("id").cloned().unwrap_or(Value::Null), "phase": phase });
        if let (Some(object), Some(id)) = (input.as_object_mut(), execution_session_id) {
            object.insert("executionSessionId".into(), id.into());
        }
        let Some(answer) = self.ports.record_delegated_phase(input) else {
            return Err(PortError::new("delegated_begin_unavailable"));
        };
        match answer?.as_f64().filter(|n| n.is_finite()) {
            Some(deadline) => Ok(Some(deadline as i64)),
            None => Err(PortError::new("delegated_begin_not_persisted")),
        }
    }

    /// The state the board's night card shows.
    pub fn night_fields(self: &Rc<Self>, settings: &Value) -> NightStatus {
        let evaluation = self.evaluate_night(settings);
        let of_decision = |key: &str| evaluation.decision.get(key).and_then(Value::as_str).map(str::to_string);
        NightStatus {
            enabled: settings.get("nightMode").is_some_and(|v| v.as_bool().unwrap_or(!v.is_null())),
            until: text(settings, "nightModeUntil").map(str::to_string),
            started_at: text(settings, "nightModeStartedAt").map(str::to_string),
            action: of_decision("action").unwrap_or_else(|| "off".into()),
            reason: of_decision("reason"),
            load1: evaluation.load1,
            cores: evaluation.cores as u32,
            busy_sessions: evaluation.busy_sessions,
            ends_in_ms: evaluation.ends_in_ms,
        }
    }
}

#[derive(Debug, Clone)]
pub struct NightEvaluation {
    /// The answer of `decideNight`: `{ action, reason }`.
    pub decision: Value,
    pub load1: f64,
    pub cores: f64,
    pub busy_sessions: u32,
    /// `None` without an end time.
    pub ends_in_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Delegation {
    /// `undefined` in the TS.
    Owner,
    /// `null`: marked, and it failed closed.
    Invalid,
    Policy(Value),
}

/// `Date.parse` of an ISO 8601 UTC time as the server writes it.
pub fn parse_iso(text: &str) -> Option<i64> {
    let number = |range: std::ops::Range<usize>| text.get(range).and_then(|s| s.parse::<i64>().ok());
    let (year, month, day) = (number(0..4)?, number(5..7)?, number(8..10)?);
    let (hour, minute, second) = (number(11..13).unwrap_or(0), number(14..16).unwrap_or(0), number(17..19).unwrap_or(0));
    let millis = if text.get(19..20) == Some(".") { number(20..23).unwrap_or(0) } else { 0 };
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    // Days since 1970-01-01 from the civil date (Howard Hinnant's algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 24 + hour) * 60 + minute) * 60_000 + second * 1000 + millis)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::fake::{with_engine, Fake};

    #[test]
    fn a_marked_card_without_its_live_policy_fails_closed() {
        with_engine(Fake::new(), |engine, _| async move {
            assert_eq!(engine.delegated_policy(&json!({ "id": "a" })), Delegation::Owner);
            let marked = json!({ "id": "a", "projectId": "p", "delegatedStartCapabilityId": "cap" });
            assert_eq!(engine.delegated_policy(&marked), Delegation::Invalid);
            assert_eq!(engine.begin_delegated(&marked, "dispatch", None), Err(PortError::new("delegated_authority_invalid")));
            assert_eq!(engine.begin_delegated(&json!({ "id": "a" }), "dispatch", None), Ok(None));
            assert_eq!(engine.attempt_cap(&marked), 2);
            assert_eq!(engine.backoff_ms("p"), 60_000);
        });
    }

    #[test]
    fn iso_times_read_back_as_javascript_reads_them() {
        assert_eq!(parse_iso("2026-01-02T03:04:05.007Z"), Some(1_767_323_045_007));
        assert_eq!(parse_iso("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(parse_iso("not a date"), None);
    }
}
