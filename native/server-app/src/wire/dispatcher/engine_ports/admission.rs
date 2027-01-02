//! The machine arithmetic of the admission (`task-dispatcher-admission.ts`).

use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_capacity::api::{
    board_has_no_local_checks, cap_mode, reservation_for_runtime, CapMode, CardWeightMeter, MemoryWait, NoCheckLedger,
    NoCheckReservations, WeighedTurn,
};
use topics_server_capacity::ports::{CapacityRules, MachineBudget as CapacityBudget, MemoryFamily, ReservedTask};
use topics_server_dispatcher::api::Task;
use topics_server_dispatcher::ports::{HostPorts, TaskStore};
use topics_server_dispatcher::ports_admission::{AdmissionPorts, NoCheckFacts, PreviewProbes};
use topics_server_metering::machine::budget::{
    admission_verdict, budget_share, estimated_agent_cost, machine_budget, reserved_cost, AdmissionVerdict, AgentCost,
    MachineBudgetSample,
};
use topics_server_metering::machine::budget_message::{machine_budget_message, memory_clause, MemoryNumbers};
use topics_server_metering::machine::card_price::{CardPriceBoard, CardPriceTask, CardPrices, LiveMemory};
use topics_server_metering::machine::governor::active_frozen_check_count;
use topics_server_metering::machine::ports::CardPriceHost;
use topics_server_review::api::evidence::build_dispatch_admission_preview;
use topics_server_review::ports::evidence::{self as review, AdmissionReadings, PortResult as ReviewResult};
use topics_server_system_around::integrations::remote_check::runs_remotely;
use topics_server_tasks::pure::board_contract::{effective_dispatch_cap, is_ci_evidence_check};
use topics_server_tasks::side::runs::attempts;

use super::{failed, lock, not_wired_once, DispatcherHost};

const HEAVY_QUEUE_ENV: &str = "TOPICS_HEAVY_CHECK_QUEUE";

fn number(value: &Value, key: &str) -> Option<f64> {
    value.get(key).and_then(Value::as_f64)
}

fn agent_cost(cost: &Value) -> AgentCost {
    serde_json::from_value(cost.clone()).unwrap_or_default()
}

/// `None` on an unreadable sample: the callers then hold, never admit.
fn budget_sample(sample: &Value) -> Option<MachineBudgetSample> {
    serde_json::from_value(sample.clone()).ok()
}

fn commands(board: &CardPriceBoard) -> Vec<String> {
    board.review_checks.iter().filter_map(|c| c.get("cmd").and_then(Value::as_str).map(str::to_string)).collect()
}

/// What `board_has_no_local_checks` reads of the rules: the two tests on a command.
/// The other methods answer the value that admits nothing.
struct CommandRules;

impl CapacityRules for CommandRules {
    fn machine_budget(&self, _sample: &topics_server_capacity::ports::BudgetSample, _share: f64) -> CapacityBudget {
        CapacityBudget { cpu_core_units: 0.0, usable_core_units: 0.0, free_quota_mem_gb: Some(0.0) }
    }
    fn agent_core_cost(&self, _recent: &[f64]) -> f64 {
        f64::INFINITY
    }
    fn agent_mem_cost(&self, _recent: &[f64]) -> f64 {
        f64::INFINITY
    }
    fn clamp_global_cap(&self, _max: f64) -> f64 {
        0.0
    }
    fn checks_mem_floor_gb(&self, _written: Option<f64>) -> f64 {
        f64::INFINITY
    }
    fn is_ci_evidence(&self, cmd: &str) -> bool {
        is_ci_evidence_check(cmd)
    }
    fn runs_remotely(&self, template: &str, cmd: &str) -> bool {
        runs_remotely(template, cmd)
    }
    fn format_memory_owners(&self, _families: &[MemoryFamily]) -> Option<String> {
        None
    }
    fn swap_used_mb(&self, _out: &str) -> Option<f64> {
        None
    }
    fn swap_total_mb(&self, _out: &str) -> Option<f64> {
        None
    }
    fn pressure_level(&self, _out: &str) -> Option<f64> {
        None
    }
}

struct Prices<'a>(&'a DispatcherHost);

impl Prices<'_> {
    fn meter<T>(&self, read: impl FnOnce(&mut CardWeightMeter) -> Option<T>) -> Option<T> {
        match self.0.app.services.find::<Mutex<CardWeightMeter>>() {
            Some(meter) => read(&mut lock(&meter)),
            None => {
                not_wired_once("server-capacity::CardWeightMeter (cards are priced from the list)");
                None
            }
        }
    }
}

impl CardPriceHost for Prices<'_> {
    fn peaks(&self) -> Vec<f64> {
        self.0.agent_mem_samples().unwrap_or_default()
    }
    fn is_cli_runtime(&self) -> bool {
        HostPorts::is_cli_runtime(self.0)
    }
    fn board(&self, project_id: &str) -> Option<CardPriceBoard> {
        serde_json::from_value(self.0.get_board_settings(project_id).ok()?).ok()
    }
    fn task_of(&self, task_id: &str) -> Option<CardPriceTask> {
        serde_json::from_value(TaskStore::get(self.0, task_id, None).ok()??.get("task")?.clone()).ok()
    }
    fn measured(&self, project_id: &str) -> Option<f64> {
        self.meter(|m| m.measured_gb(Some(project_id)))
    }
    fn machine_measured(&self) -> Option<f64> {
        self.meter(CardWeightMeter::machine_measured_gb)
    }
    fn observed_gb(&self, task_id: &str) -> Option<f64> {
        self.0.card_live_tree_gb(task_id)
    }
    fn live_gb(&self, task_id: &str) -> Option<LiveMemory> {
        serde_json::from_value(self.0.card_live_gb(task_id)?).ok()
    }
    fn burst_gb(&self, task_id: &str) -> Option<f64> {
        self.0.card_check_burst_gb(task_id)
    }
    fn own_peak_gb(&self, task_id: &str) -> Option<f64> {
        self.0.card_observed_peak_gb(task_id)
    }
    fn measured_peaks(&self) -> Vec<f64> {
        self.0.measured_card_peaks_gb().unwrap_or_default()
    }
    fn remote_template(&self) -> String {
        std::env::var(HEAVY_QUEUE_ENV).unwrap_or_default()
    }
    fn has_no_local_checks(&self, board: &CardPriceBoard, template: &str) -> bool {
        board_has_no_local_checks(&commands(board), template, &CommandRules)
    }
    fn declared_elsewhere(&self, board: &CardPriceBoard, template: &str) -> bool {
        commands(board).iter().any(|cmd| is_ci_evidence_check(cmd) || runs_remotely(template, cmd))
    }
    fn reservation_for_runtime(&self, cli: bool) -> f64 {
        reservation_for_runtime(cli)
    }
}

fn launches_f64(launches: &[(String, i64)]) -> Vec<(String, f64)> {
    launches.iter().map(|(id, at)| (id.clone(), *at as f64)).collect()
}

struct Preview<'a>(&'a dyn PreviewProbes);

impl AdmissionReadings for Preview<'_> {
    type Cap = Value;
    fn drain_block(&self) -> ReviewResult<Option<String>> {
        Ok(self.0.drain_block())
    }
    fn frozen_count(&self) -> ReviewResult<f64> {
        Ok(f64::from(self.0.frozen_count()))
    }
    fn floor_verdict(&self) -> ReviewResult<Option<review::FloorVerdict>> {
        Ok(serde_json::from_value(self.0.floor_verdict()).ok())
    }
    fn global_cap(&self) -> ReviewResult<Value> {
        self.0.global_cap()
    }
    fn counts_resources(&self, cap: &Value) -> bool {
        in_resources_mode(cap)
    }
    fn budget_verdict(&self, cap: &Value) -> ReviewResult<Option<review::BudgetVerdict>> {
        let Some(read) = self.0.budget_verdict(cap) else { return Ok(None) };
        serde_json::from_value(read).map(Some).map_err(|e| e.to_string())
    }
    fn project_paused(&self) -> ReviewResult<bool> {
        Ok(self.0.project_paused())
    }
    fn memory_clause(&self, verdict: &review::AdmissionVerdict, mem: &review::MemoryUse) -> ReviewResult<Option<String>> {
        let clause =
            memory_clause(verdict.blocked_by.as_deref(), verdict.cost_mem_gb, verdict.free_quota_mem_gb, mem.our_mem_gb, mem.usable_mem_gb);
        Ok(clause.map(str::to_string))
    }
}

fn in_resources_mode(cap: &Value) -> bool {
    cap_mode(cap.get("mode").and_then(Value::as_str)) == CapMode::Resources
}

fn reserved_task(task: &Task) -> ReservedTask {
    let text = |key: &str| task.get(key).and_then(Value::as_str).map(str::to_string);
    ReservedTask {
        id: text("id").unwrap_or_default(),
        project_id: text("projectId").unwrap_or_default(),
        status: text("status").unwrap_or_default(),
        dispatch_weight: text("dispatchWeight"),
    }
}

impl DispatcherHost {
    fn ledger(&self) -> Option<Arc<Mutex<NoCheckLedger>>> {
        let found = self.app.services.find::<Mutex<NoCheckLedger>>();
        if found.is_none() {
            // No ledger, no exemption: the stricter answer.
            not_wired_once("server-capacity::NoCheckLedger (no no-check exemption is given)");
        }
        found
    }

    fn reservations(&self) -> Option<Arc<NoCheckReservations>> {
        let found = self.app.services.find::<NoCheckReservations>();
        if found.is_none() {
            not_wired_once("server-capacity::NoCheckReservations");
        }
        found
    }
}

impl AdmissionPorts for DispatcherHost {
    fn active_frozen_check_count(&self) -> u32 {
        u32::try_from(active_frozen_check_count()).unwrap_or(u32::MAX)
    }
    fn cap_in_resources_mode(&self, cap: &Value) -> bool {
        in_resources_mode(cap)
    }
    fn effective_dispatch_cap(&self, cap: &Value, recommended: Option<f64>) -> f64 {
        let auto = cap.get("auto").and_then(Value::as_bool) == Some(true);
        effective_dispatch_cap(auto, number(cap, "max").unwrap_or(0.0), recommended)
    }
    fn reservation_for_runtime(&self, is_cli: bool) -> f64 {
        reservation_for_runtime(is_cli)
    }
    fn budget_share(&self, cap: &Value) -> f64 {
        budget_share(number(cap, "budgetShare"))
    }
    fn estimated_agent_cost(&self, samples: &[f64]) -> f64 {
        estimated_agent_cost(samples)
    }
    fn reserved_core_units(&self, launches: &[i64], cost: &Value, now_ms: i64) -> f64 {
        let at: Vec<f64> = launches.iter().map(|at| *at as f64).collect();
        reserved_cost(&at, agent_cost(cost), now_ms as f64).core_units
    }
    fn budget_admission_verdict(&self, sample: &Value, share: f64, cost: &Value, gate: &str) -> Value {
        budget_sample(sample)
            .and_then(|sample| serde_json::to_value(admission_verdict(&sample, share, agent_cost(cost), gate == "holding")).ok())
            .unwrap_or_else(|| json!({ "admit": false, "state": "holding", "blockedBy": "memory" }))
    }
    fn usable_mem_gb(&self, sample: &Value, share: f64) -> f64 {
        budget_sample(sample).map_or(0.0, |sample| machine_budget(&sample, share).usable_mem_gb)
    }
    fn machine_budget_message(&self, verdict: &Value, _cores: f64, share: f64, mem: &Value) -> String {
        let n = |key: &str| number(verdict, key).unwrap_or(0.0);
        let verdict = AdmissionVerdict {
            admit: verdict.get("admit").and_then(Value::as_bool) == Some(true),
            state: if verdict.get("state").and_then(Value::as_str) == Some("admitting") { "admitting" } else { "holding" },
            blocked_by: match verdict.get("blockedBy").and_then(Value::as_str) {
                Some("cpu") => Some("cpu"),
                Some("memory") => Some("memory"),
                _ => None,
            },
            first_agent_exempt: verdict.get("firstAgentExempt").and_then(Value::as_bool) == Some(true),
            used_core_units: n("usedCoreUnits"),
            usable_core_units: n("usableCoreUnits"),
            budget_core_units: n("budgetCoreUnits"),
            cost_core_units: n("costCoreUnits"),
            cost_mem_gb: n("costMemGB"),
            free_quota_mem_gb: number(verdict, "freeQuotaMemGB"),
            pending_admissions: n("pendingAdmissions"),
        };
        let mem: Option<MemoryNumbers> = serde_json::from_value(mem.clone()).ok();
        machine_budget_message(&verdict, share, mem.as_ref())
    }
    fn build_admission_preview(&self, probes: &dyn PreviewProbes) -> Option<Value> {
        serde_json::to_value(build_dispatch_admission_preview(&Preview(probes))?).ok()
    }
    fn log_reservation(&self, line: &str) {
        println!("{line}");
    }
    fn set_memory_wait(&self, wait: Option<(f64, f64)>) {
        self.signal().set_memory_wait(wait.map(|(need_gb, free_gb)| MemoryWait { need_gb, free_gb: Some(free_gb) }));
    }

    fn card_price_gb(&self, project_id: Option<&str>, dispatch_weight: Option<&str>) -> f64 {
        CardPrices(Prices(self)).price_for(project_id, dispatch_weight)
    }
    fn card_reservation_per_card(&self, launches: &[(String, i64)], now_ms: i64) -> Vec<(String, f64)> {
        CardPrices(Prices(self)).reservation_per_card(&launches_f64(launches), now_ms as f64)
    }
    fn card_reserved_mem_gb(&self, launches: &[(String, i64)], now_ms: i64) -> f64 {
        CardPrices(Prices(self)).reserved_mem_gb(&launches_f64(launches), now_ms as f64)
    }
    fn sample_card_weights(&self, tree_gb: Option<f64>, cards: &[(String, String)]) {
        let turns: Vec<WeighedTurn> =
            cards.iter().map(|(task_id, project_id)| WeighedTurn { task_id: task_id.clone(), project_id: project_id.clone() }).collect();
        Prices(self).meter(|m| {
            m.sample(tree_gb, &turns);
            None::<()>
        });
    }
    fn finish_card_weight(&self, task_id: &str) {
        Prices(self).meter(|m| {
            m.finish(task_id);
            None::<()>
        });
    }

    fn exemption_task_ids(&self) -> Vec<String> {
        self.ledger().map_or_else(Vec::new, |l| lock(&l).task_ids())
    }
    fn exemption_reservation_gb(&self) -> f64 {
        self.ledger().map_or(0.0, |l| lock(&l).reservation_gb())
    }
    fn exemption_of(&self, task_id: &str) -> Option<f64> {
        let ledger = self.ledger()?;
        let held = lock(&ledger).get(task_id);
        held
    }
    fn exemption_reserve(&self, task_id: &str, gb: f64) -> bool {
        self.ledger().is_some_and(|l| lock(&l).reserve(task_id, gb))
    }
    fn clear_reservation(&self, task_id: &str) {
        if let Some(reservations) = self.reservations() {
            reservations.clear(task_id);
        }
    }
    fn release_invalid_reservations(&self, _facts: &NoCheckFacts) {
        if let Some(reservations) = self.reservations() {
            reservations.release_invalid();
        }
    }
    fn release_inactive_reservations(&self, _facts: &NoCheckFacts) {
        if let Some(reservations) = self.reservations() {
            reservations.release_inactive();
        }
    }
    fn reservation_for(&self, task: &Task, _facts: &NoCheckFacts) -> Option<f64> {
        self.reservations()?.reservation_for(&reserved_task(task))
    }
    fn restore_reservation(&self, task: &Task) -> bool {
        self.reservations().is_some_and(|r| r.restore(&reserved_task(task)))
    }
    fn note_exemption_start(&self, task_id: &str, attempt_id: &str, reservation_gb: f64) {
        if let Some(reservations) = self.reservations() {
            if let Err(error) = reservations.note_start(task_id, attempt_id, reservation_gb) {
                self.log("exemption start not noted", Some(&error));
            }
        }
    }
    fn persist_reservation(&self, task_id: &str, gb: f64) -> Result<(), String> {
        let id = task_id.to_string();
        self.write_db(move |c| attempts::set_no_local_checks_reservation(c, &id, Some(gb)).map_err(failed)).map_err(|e| e.message)
    }
    fn clear_inactive_reservations_at_boot(&self) -> Result<(), String> {
        self.write_db(|c| attempts::clear_inactive_no_local_checks_reservations(c).map_err(failed)).map_err(|e| e.message)
    }
}
