//! Foreign functions of the admission part: the machine arithmetic of
//! `shared/board.ts` (tasks), the capacity gates, the card price and weight
//! meters (usage, capacity), the no-check reservation ledger and manager
//! (capacity) and the admission preview (review). Money caps are translated
//! here already (`spend_cap.rs`), read through `TaskStore`.

use serde_json::Value;

use crate::api::Task;

/// The engine facts the no-check reservation manager asks for.
#[derive(Debug, Clone, Default)]
pub struct NoCheckFacts {
    /// Cards with a run in flight.
    pub in_flight: Vec<String>,
    /// `localMemorySeatTaken()`.
    pub seat_taken: bool,
}

/// What `buildDispatchAdmissionPreview` asks, answered by the engine.
pub trait PreviewProbes {
    fn drain_block(&self) -> Option<String>;
    fn frozen_count(&self) -> u32;
    /// `ResourceFloorVerdict`; may be asked twice for a child (`memory_warmup`).
    fn floor_verdict(&self) -> Value;
    fn global_cap(&self) -> Result<Value, String>;
    /// `false` when the preview has no project or does not ask it.
    fn project_paused(&self) -> bool;
    /// `{ verdict, mem }` of the tick's own budget verdict, `None` without a sample.
    fn budget_verdict(&self, cap: &Value) -> Option<Value>;
}

pub trait AdmissionPorts: Send + Sync {
    /// `activeFrozenCheckCount()` of `budget-governor.ts`.
    fn active_frozen_check_count(&self) -> u32;
    /// `capMode(cap) === "resources"`.
    fn cap_in_resources_mode(&self, cap: &Value) -> bool;
    /// `effectiveDispatchCap(cap, recommended)`.
    fn effective_dispatch_cap(&self, cap: &Value, recommended: Option<f64>) -> f64;
    /// `reservationForRuntime(isCli)`.
    fn reservation_for_runtime(&self, is_cli: bool) -> f64;
    /// `budgetShare(cap)`.
    fn budget_share(&self, cap: &Value) -> f64;
    /// `estimatedAgentCost(samples)`.
    fn estimated_agent_cost(&self, samples: &[f64]) -> f64;
    /// `reservedCost(launches, cost, now).coreUnits`.
    fn reserved_core_units(&self, launches: &[i64], cost: &Value, now_ms: i64) -> f64;
    /// `admissionVerdict(sample, share, cost, gate)`.
    fn budget_admission_verdict(&self, sample: &Value, share: f64, cost: &Value, gate: &str) -> Value;
    /// `machineBudget(sample, share).usableMemGB`.
    fn usable_mem_gb(&self, sample: &Value, share: f64) -> f64;
    /// `machineBudgetMessage(verdict, cores, share, mem)`.
    fn machine_budget_message(&self, verdict: &Value, cores: f64, share: f64, mem: &Value) -> String;
    /// `buildDispatchAdmissionPreview` with `memoryClause`.
    fn build_admission_preview(&self, probes: &dyn PreviewProbes) -> Option<Value>;
    /// The `[dispatch] memory reserve ...` line (`console.log`, no dispatcher prefix).
    fn log_reservation(&self, line: &str);
    /// `setMemoryWait` of `dispatch-block-signal.ts`: `(needGB, freeGB)`.
    fn set_memory_wait(&self, wait: Option<(f64, f64)>);

    // `dispatch-card-price.ts` and `dispatch-card-weight.ts`.
    fn card_price_gb(&self, project_id: Option<&str>, dispatch_weight: Option<&str>) -> f64;
    /// `reservationPerCard(entries, now)`: `(task_id, gb)`.
    fn card_reservation_per_card(&self, launches: &[(String, i64)], now_ms: i64) -> Vec<(String, f64)>;
    /// `reservedMemGB(entries, now)`.
    fn card_reserved_mem_gb(&self, launches: &[(String, i64)], now_ms: i64) -> f64;
    fn sample_card_weights(&self, tree_gb: Option<f64>, cards: &[(String, String)]);
    fn finish_card_weight(&self, task_id: &str);

    // `NoCheckExemptionLedger` and `createNoCheckReservationManager`.
    fn exemption_task_ids(&self) -> Vec<String>;
    fn exemption_reservation_gb(&self) -> f64;
    fn exemption_of(&self, task_id: &str) -> Option<f64>;
    /// `ledger.reserve`: `false` when a reservation is already held.
    fn exemption_reserve(&self, task_id: &str, gb: f64) -> bool;
    fn clear_reservation(&self, task_id: &str);
    fn release_invalid_reservations(&self, facts: &NoCheckFacts);
    fn release_inactive_reservations(&self, facts: &NoCheckFacts);
    fn reservation_for(&self, task: &Task, facts: &NoCheckFacts) -> Option<f64>;
    fn restore_reservation(&self, task: &Task) -> bool;
    fn note_exemption_start(&self, task_id: &str, attempt_id: &str, reservation_gb: f64);
    /// `attempts.setNoLocalChecksReservation(taskId, gb)`; absent = `Ok`.
    fn persist_reservation(&self, task_id: &str, gb: f64) -> Result<(), String>;
    /// `attempts.clearInactiveNoLocalChecksReservations()`, once at boot.
    fn clear_inactive_reservations_at_boot(&self) -> Result<(), String>;
}

#[cfg(any(test, feature = "fake"))]
pub use fake::FakeAdmission;

#[cfg(any(test, feature = "fake"))]
mod fake {
    use std::sync::{Mutex, MutexGuard, PoisonError};

    use indexmap::IndexMap;
    use serde_json::{json, Value};

    use super::*;
    use crate::fake::Fake;

    /// Knobs of the fake machine, read with `fake.other::<FakeAdmission>()`.
    #[derive(Default)]
    pub struct FakeAdmission {
        pub knobs: Mutex<Knobs>,
    }

    #[derive(Default, Clone)]
    pub struct Knobs {
        /// Answer of the budget verdict in resources mode.
        pub budget_verdict: Option<Value>,
        pub frozen: u32,
        pub card_price_gb: f64,
        pub light_price_gb: Option<f64>,
        pub ledger: IndexMap<String, f64>,
        pub reservation_offer: Option<f64>,
        pub memory_wait: Option<(f64, f64)>,
        pub weights_finished: Vec<String>,
    }

    impl FakeAdmission {
        pub fn knobs(&self) -> MutexGuard<'_, Knobs> {
            self.knobs.lock().unwrap_or_else(PoisonError::into_inner)
        }
    }

    impl Fake {
        fn admission(&self) -> std::sync::Arc<FakeAdmission> {
            self.other::<FakeAdmission>()
        }
    }

    impl AdmissionPorts for Fake {
        fn active_frozen_check_count(&self) -> u32 {
            if let Some(n) = self.rule("activeFrozenCount", json!([])).and_then(|v| v.as_u64()) {
                return n as u32;
            }
            self.admission().knobs().frozen
        }
        fn cap_in_resources_mode(&self, cap: &Value) -> bool {
            if let Some(mode) = self.rule("capInResourcesMode", json!([cap])).and_then(|v| v.as_bool()) {
                return mode;
            }
            cap.get("mode").and_then(Value::as_str) == Some("resources")
        }
        fn effective_dispatch_cap(&self, cap: &Value, recommended: Option<f64>) -> f64 {
            if let Some(n) = self.rule("effectiveDispatchCap", json!([cap, recommended])).and_then(|v| v.as_f64()) {
                return n;
            }
            let max = cap.get("max").and_then(Value::as_f64).unwrap_or(3.0);
            match (cap.get("auto").and_then(Value::as_bool), recommended) {
                (Some(true), Some(recommended)) => recommended.min(max),
                _ => max,
            }
        }
        fn reservation_for_runtime(&self, is_cli: bool) -> f64 {
            if is_cli { 0.42 } else { 1.0 }
        }
        fn budget_share(&self, _cap: &Value) -> f64 {
            if let Some(n) = self.rule("budgetShare", json!([_cap])).and_then(|v| v.as_f64()) {
                return n;
            }
            0.7
        }
        fn estimated_agent_cost(&self, _samples: &[f64]) -> f64 {
            if let Some(n) = self.rule("estimatedAgentCost", json!([_samples])).and_then(|v| v.as_f64()) {
                return n;
            }
            1.0
        }
        fn reserved_core_units(&self, launches: &[i64], _cost: &Value, _now_ms: i64) -> f64 {
            if let Some(n) = self.rule("reservedCoreUnits", json!([launches, _cost, _now_ms])).and_then(|v| v.as_f64()) {
                return n;
            }
            launches.len() as f64
        }
        fn budget_admission_verdict(&self, _sample: &Value, _share: f64, _cost: &Value, _gate: &str) -> Value {
            if let Some(verdict) = self.rule("admissionVerdict", json!([_sample, _share, _cost, _gate])) {
                return verdict;
            }
            self.admission().knobs().budget_verdict.clone().unwrap_or_else(|| json!({ "admit": true, "state": "admitting", "blockedBy": null }))
        }
        fn usable_mem_gb(&self, _sample: &Value, _share: f64) -> f64 {
            if let Some(n) = self.rule("usableMemGB", json!([_sample, _share])).and_then(|v| v.as_f64()) {
                return n;
            }
            16.0
        }
        fn machine_budget_message(&self, verdict: &Value, _cores: f64, _share: f64, _mem: &Value) -> String {
            if let Some(line) = self.rule("machineBudgetMessage", json!([verdict, _cores, _share, _mem])).and_then(|v| v.as_str().map(str::to_string)) {
                return line;
            }
            format!("budget: {}", verdict.get("blockedBy").and_then(Value::as_str).unwrap_or(""))
        }
        fn build_admission_preview(&self, probes: &dyn PreviewProbes) -> Option<Value> {
            let held = probes.drain_block().or_else(|| probes.floor_verdict().get("reason").and_then(Value::as_str).map(str::to_string));
            held.map(|reason| json!({ "admit": false, "reason": reason }))
        }
        fn log_reservation(&self, line: &str) {
            self.state().logs.push(line.to_string());
        }
        fn set_memory_wait(&self, wait: Option<(f64, f64)>) {
            self.rule("setMemoryWait", json!([wait]));
            self.admission().knobs().memory_wait = wait;
        }
        fn card_price_gb(&self, _project_id: Option<&str>, dispatch_weight: Option<&str>) -> f64 {
            if let Some(n) = self.rule("cardPriceGB", json!([_project_id, dispatch_weight])).and_then(|v| v.as_f64()) {
                return n;
            }
            let knobs = self.admission().knobs().clone();
            match (dispatch_weight, knobs.light_price_gb) {
                (Some("light"), Some(light)) => light,
                _ => knobs.card_price_gb,
            }
        }
        fn card_reservation_per_card(&self, launches: &[(String, i64)], _now_ms: i64) -> Vec<(String, f64)> {
            if let Some(rows) = self.rule("reservationPerCard", json!([launches, _now_ms])).and_then(|v| serde_json::from_value(v).ok()) {
                return rows;
            }
            let price = self.admission().knobs().card_price_gb;
            launches.iter().map(|(id, _)| (id.clone(), price)).collect()
        }
        fn card_reserved_mem_gb(&self, launches: &[(String, i64)], _now_ms: i64) -> f64 {
            if let Some(n) = self.rule("reservedMemGB", json!([launches, _now_ms])).and_then(|v| v.as_f64()) {
                return n;
            }
            self.admission().knobs().card_price_gb * launches.len() as f64
        }
        fn sample_card_weights(&self, _tree_gb: Option<f64>, _cards: &[(String, String)]) {}
        fn finish_card_weight(&self, task_id: &str) {
            self.admission().knobs().weights_finished.push(task_id.to_string());
        }
        fn exemption_task_ids(&self) -> Vec<String> {
            self.admission().knobs().ledger.keys().cloned().collect()
        }
        fn exemption_reservation_gb(&self) -> f64 {
            self.admission().knobs().ledger.values().sum()
        }
        fn exemption_of(&self, task_id: &str) -> Option<f64> {
            self.admission().knobs().ledger.get(task_id).copied()
        }
        fn exemption_reserve(&self, task_id: &str, gb: f64) -> bool {
            let ledger = self.admission();
            let mut knobs = ledger.knobs();
            if !knobs.ledger.is_empty() {
                return false;
            }
            knobs.ledger.insert(task_id.to_string(), gb);
            true
        }
        fn clear_reservation(&self, task_id: &str) {
            self.admission().knobs().ledger.shift_remove(task_id);
        }
        fn release_invalid_reservations(&self, _facts: &NoCheckFacts) {}
        fn release_inactive_reservations(&self, facts: &NoCheckFacts) {
            let ids = self.exemption_task_ids();
            for id in ids.into_iter().filter(|id| !facts.in_flight.contains(id)) {
                if self.card(&id).get("status").and_then(Value::as_str) != Some("in_progress") {
                    self.clear_reservation(&id);
                }
            }
        }
        fn reservation_for(&self, task: &Task, facts: &NoCheckFacts) -> Option<f64> {
            let knobs = self.admission().knobs().clone();
            let heavy = task.get("dispatchWeight").and_then(Value::as_str) == Some("heavy");
            if heavy || !knobs.ledger.is_empty() || facts.seat_taken {
                return None;
            }
            knobs.reservation_offer
        }
        fn restore_reservation(&self, task: &Task) -> bool {
            self.exemption_of(task.get("id").and_then(Value::as_str).unwrap_or("")).is_some()
        }
        fn note_exemption_start(&self, _task_id: &str, _attempt_id: &str, _reservation_gb: f64) {}
        fn persist_reservation(&self, _task_id: &str, _gb: f64) -> Result<(), String> {
            Ok(())
        }
        fn clear_inactive_reservations_at_boot(&self) -> Result<(), String> {
            Ok(())
        }
    }
}
