//! Foreign functions of the overflow part. The placement rules belong to the
//! capacity slice (`dispatch-overflow.ts`, `dispatch-fleet-plan.ts`, the block
//! signal: `topics_server_capacity` already carries them), branch carrying to
//! worktree, machine capabilities to nodes, the breakers to agents-around.
//! Machines and cards cross as the JSON Bun builds.

use serde_json::Value;

/// `overflowEligible(card, board, localId, repo, bridge)` arguments.
pub struct Eligibility<'a> {
    /// The card with `delegated` and `description` filled as the caller does.
    pub card: &'a Value,
    pub settings: &'a Value,
    pub local_id: Option<&'a str>,
    pub root: Option<&'a str>,
    pub home: &'a str,
    /// The Mac bridge's verdict; `None` = bridge off.
    pub bridge: Option<&'a dyn Fn(&Value) -> bool>,
}

/// `OverflowChoice`.
pub struct Choice<'a> {
    pub cloud_credit: bool,
    pub cloud_paced: bool,
    pub cloud_first: bool,
    pub github_origin: bool,
    pub model: Option<&'a str>,
    pub card_mb: Option<f64>,
    pub requires: Option<Vec<String>>,
    pub load: &'a dyn Fn(&str) -> f64,
    pub wake_blocked: &'a dyn Fn(&str) -> bool,
}

pub trait OverflowPorts: Send + Sync {
    /// `os.homedir()`.
    fn home_dir(&self) -> String;

    // dispatch-overflow.ts (capacity).
    fn overflow_eligible(&self, ask: &Eligibility) -> bool;
    fn mac_only_match(&self, card: &Value, root: Option<&str>, home: &str) -> Option<String>;
    fn needs_mac_bridge(&self, card: &Value, root: Option<&str>, home: &str) -> bool;
    fn effective_requires(&self, card: &Value) -> Option<Vec<String>>;
    fn machine_fits_requires(&self, machine: &Value, requires: Option<&[String]>) -> bool;
    fn machine_slots(&self, machine: &Value, running: f64, now_ms: i64, card_mb: Option<f64>) -> f64;
    fn machine_forbidden(&self, machine: &Value, wake_blocked: &dyn Fn(&str) -> bool) -> bool;
    fn machine_lacks_model(&self, machine: &Value, model: Option<&str>) -> bool;
    fn machine_mute(&self, machine: &Value, now_ms: i64) -> bool;
    fn pin_bound_reason(&self, card: &Value, pinned: &Value, others: &[Value]) -> Option<String>;
    fn pick_overflow_machine(&self, machines: &[Value], choice: &Choice) -> Option<Value>;
    fn pick_reassign_target(&self, machines: &[Value], pinned_id: &str, choice: &Choice) -> Option<Value>;
    fn pick_node_to_wake(&self, machines: &[Value], model: Option<&str>, load: &dyn Fn(&str) -> f64, due: &dyn Fn(&str) -> bool) -> Option<Value>;
    /// `createSentLedger().withSent` and `.noteSent`.
    fn with_sent(&self, machine: &Value) -> Value;
    fn note_sent(&self, machine: &Value);
    fn pin_bound_note(&self, machine_name: &str, reason: &str) -> String;
    fn reassign_note(&self, from: &str, to: Option<&str>, mute_minutes: Option<i64>) -> String;
    fn text_hold_note(&self, matched: &str) -> String;
    fn verdict_hold_note(&self) -> String;
    fn overflow_note(&self, machine_name: &str) -> String;

    // machine-capabilities.ts (nodes).
    fn missing_capabilities(&self, capabilities: &Value, requires: &[String]) -> Vec<String>;
    fn capability_wait_reason(&self, missing: &[String], holder: Option<&str>) -> String;

    // branch-on-origin.ts (worktree).
    fn carried_branch(&self, task: &Value, phantom: &[String]) -> Option<String>;

    // dispatch-fleet-plan.ts (capacity): `kind` is `heavy`, `native` or `cli`.
    fn predict_card_mb(&self, kind: &str, measured_peak_mb: Option<f64>) -> f64;

    // wake-breaker.ts and node-publish-block.ts.
    /// `nodeBlocked`: the wake or the hang breaker is open.
    fn node_blocked(&self, machine_id: &str) -> bool;
    /// `wakeBreaker.hasFailed`.
    fn wake_has_failed(&self, machine_id: &str) -> bool;
    fn wake_failed(&self, machine_id: &str);
    fn wake_probe_due(&self, machine_id: &str) -> bool;
    fn wake_probe_begin(&self, machine_id: &str);
    fn wake_probe_settle(&self, machine_id: &str);
    fn wake_probe_next_at(&self, machine_id: &str) -> Option<i64>;
    fn publish_blocked(&self, machine_id: &str, project_id: &str, now_ms: i64) -> bool;

    // dispatch-block-signal.ts (capacity).
    fn set_node_waking(&self, task_id: &str, note: Option<Value>);
    fn set_cloud_pace_hold(&self, task_id: &str, reason: Option<String>);
    fn set_cloud_refusal_hold(&self, task_id: &str, hold: Option<Value>);
}

#[cfg(any(test, feature = "fake"))]
pub use fake::FakeOverflow;

/// Simple placement rules: enough to drive the engine, not the capacity slice's.
#[cfg(any(test, feature = "fake"))]
mod fake {
    use std::collections::{HashMap, HashSet};
    use std::sync::{Mutex, MutexGuard, PoisonError};

    use serde_json::json;

    use super::*;
    use crate::fake::Fake;

    #[derive(Default)]
    pub struct FakeOverflow {
        knobs: Mutex<Knobs>,
    }

    #[derive(Default)]
    pub struct Knobs {
        pub eligible: bool,
        pub blocked: HashSet<String>,
        pub wake_failed: HashSet<String>,
        pub probes: HashMap<String, i64>,
        pub cloud_refusals: HashMap<String, Value>,
        pub waking: HashMap<String, Value>,
    }

    impl FakeOverflow {
        pub fn knobs(&self) -> MutexGuard<'_, Knobs> {
            self.knobs.lock().unwrap_or_else(PoisonError::into_inner)
        }
    }

    impl Fake {
        fn overflow_knobs(&self) -> std::sync::Arc<FakeOverflow> {
            self.other::<FakeOverflow>()
        }
    }

    fn id(machine: &Value) -> &str {
        machine.get("id").and_then(Value::as_str).unwrap_or("")
    }

    fn strings(value: Option<&Value>) -> Vec<String> {
        value.and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default()
    }

    impl OverflowPorts for Fake {
        fn home_dir(&self) -> String {
            "/home/u".into()
        }
        fn overflow_eligible(&self, _ask: &Eligibility) -> bool {
            self.overflow_knobs().knobs().eligible
        }
        fn mac_only_match(&self, _card: &Value, _root: Option<&str>, _home: &str) -> Option<String> {
            None
        }
        fn needs_mac_bridge(&self, _card: &Value, _root: Option<&str>, _home: &str) -> bool {
            false
        }
        fn effective_requires(&self, card: &Value) -> Option<Vec<String>> {
            card.get("requires").filter(|r| r.is_array()).map(|r| strings(Some(r)))
        }
        fn machine_fits_requires(&self, machine: &Value, requires: Option<&[String]>) -> bool {
            let has = strings(machine.get("capabilities"));
            requires.unwrap_or_default().iter().all(|r| has.contains(r))
        }
        fn machine_slots(&self, machine: &Value, _running: f64, _now_ms: i64, _card_mb: Option<f64>) -> f64 {
            machine.get("slots").and_then(Value::as_f64).unwrap_or(2.0)
        }
        fn machine_forbidden(&self, machine: &Value, wake_blocked: &dyn Fn(&str) -> bool) -> bool {
            machine.get("slots").and_then(Value::as_f64) == Some(0.0) || wake_blocked(id(machine))
        }
        fn machine_lacks_model(&self, _machine: &Value, _model: Option<&str>) -> bool {
            false
        }
        fn machine_mute(&self, _machine: &Value, _now_ms: i64) -> bool {
            false
        }
        fn pin_bound_reason(&self, _card: &Value, _pinned: &Value, _others: &[Value]) -> Option<String> {
            None
        }
        fn pick_overflow_machine(&self, machines: &[Value], choice: &Choice) -> Option<Value> {
            machines
                .iter()
                .find(|m| {
                    m.get("online").and_then(Value::as_bool) == Some(true)
                        && !(choice.wake_blocked)(id(m))
                        && (choice.load)(id(m)) < self.machine_slots(m, 0.0, 0, None)
                })
                .cloned()
        }
        fn pick_reassign_target(&self, machines: &[Value], pinned_id: &str, choice: &Choice) -> Option<Value> {
            let allowed: Vec<Value> = machines.iter().filter(|m| id(m) != pinned_id && !self.machine_forbidden(m, choice.wake_blocked)).cloned().collect();
            self.pick_overflow_machine(&allowed, choice)
        }
        fn pick_node_to_wake(&self, machines: &[Value], _model: Option<&str>, _load: &dyn Fn(&str) -> f64, due: &dyn Fn(&str) -> bool) -> Option<Value> {
            machines.iter().find(|m| m.get("online").and_then(Value::as_bool) == Some(false) && due(id(m))).cloned()
        }
        fn with_sent(&self, machine: &Value) -> Value {
            machine.clone()
        }
        fn note_sent(&self, _machine: &Value) {}
        fn pin_bound_note(&self, machine_name: &str, reason: &str) -> String {
            format!("{machine_name}: {reason}")
        }
        fn reassign_note(&self, from: &str, to: Option<&str>, _mute_minutes: Option<i64>) -> String {
            format!("moved {from} -> {}", to.unwrap_or("local"))
        }
        fn text_hold_note(&self, matched: &str) -> String {
            format!("text hold {matched}")
        }
        fn verdict_hold_note(&self) -> String {
            "verdict hold".into()
        }
        fn overflow_note(&self, machine_name: &str) -> String {
            format!("moved to {machine_name}")
        }
        fn missing_capabilities(&self, capabilities: &Value, requires: &[String]) -> Vec<String> {
            let has = strings(capabilities.get("tokens"));
            requires.iter().filter(|r| !has.contains(r)).cloned().collect()
        }
        fn capability_wait_reason(&self, missing: &[String], holder: Option<&str>) -> String {
            format!("waits for {} ({})", missing.join(","), holder.unwrap_or("nobody"))
        }
        fn carried_branch(&self, task: &Value, phantom: &[String]) -> Option<String> {
            ["deliveryBranch", "priorBranch"]
                .iter()
                .filter_map(|k| task.get(*k).and_then(Value::as_str))
                .find(|b| !b.is_empty() && !phantom.iter().any(|p| p == b))
                .map(str::to_string)
        }
        fn predict_card_mb(&self, kind: &str, measured_peak_mb: Option<f64>) -> f64 {
            measured_peak_mb.unwrap_or(if kind == "heavy" { 8192.0 } else { 1024.0 })
        }
        fn node_blocked(&self, machine_id: &str) -> bool {
            self.overflow_knobs().knobs().blocked.contains(machine_id)
        }
        fn wake_has_failed(&self, machine_id: &str) -> bool {
            self.overflow_knobs().knobs().wake_failed.contains(machine_id)
        }
        fn wake_failed(&self, machine_id: &str) {
            self.overflow_knobs().knobs().wake_failed.insert(machine_id.to_string());
        }
        fn wake_probe_due(&self, machine_id: &str) -> bool {
            !self.overflow_knobs().knobs().probes.contains_key(machine_id)
        }
        fn wake_probe_begin(&self, machine_id: &str) {
            let next = self.state().clock_offset_ms + topics_server_core::js::now_ms() + 3_600_000;
            self.overflow_knobs().knobs().probes.insert(machine_id.to_string(), next);
        }
        fn wake_probe_settle(&self, machine_id: &str) {
            self.overflow_knobs().knobs().probes.remove(machine_id);
        }
        fn wake_probe_next_at(&self, machine_id: &str) -> Option<i64> {
            self.overflow_knobs().knobs().probes.get(machine_id).copied()
        }
        fn publish_blocked(&self, _machine_id: &str, _project_id: &str, _now_ms: i64) -> bool {
            false
        }
        fn set_node_waking(&self, task_id: &str, note: Option<Value>) {
            let knobs = self.overflow_knobs();
            match note {
                Some(note) => knobs.knobs().waking.insert(task_id.to_string(), note),
                None => knobs.knobs().waking.remove(task_id),
            };
        }
        fn set_cloud_pace_hold(&self, _task_id: &str, _reason: Option<String>) {}
        fn set_cloud_refusal_hold(&self, task_id: &str, hold: Option<Value>) {
            let knobs = self.overflow_knobs();
            match hold {
                Some(hold) => knobs.knobs().cloud_refusals.insert(task_id.to_string(), json!(hold)),
                None => knobs.knobs().cloud_refusals.remove(task_id),
            };
        }
    }
}
