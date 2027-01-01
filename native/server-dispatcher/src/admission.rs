//! `task-dispatcher-admission.ts`: what lets one more agent start.
//!
//! The arithmetic of other slices (machine budget, card price, reservation
//! ledger, preview) is reached through [`AdmissionPorts`]; what is here is the
//! order of the questions and the state they move.

use std::cell::RefCell;
use std::collections::HashSet;
use std::rc::Rc;

use serde_json::{json, Value};

use crate::api::Task;
use crate::engine::Engine;
use crate::ports_admission::{NoCheckFacts, PreviewProbes};
use crate::ports::Ports;
use crate::ports_helpers::SpendStore;
use crate::spend_cap::{task_spend_message, SpendBrake};
use crate::types::{text, TaskExt};

/// `ADMISSION_SPACING_MS` of `shared/machine-budget.ts`.
pub const ADMISSION_SPACING_MS: i64 = 9_000;
/// `NATIVE_CHILD_PRICE_GB`, `NATIVE_CHILD_FLOOR_GB` of `dispatch-capacity.ts`.
const NATIVE_CHILD_PRICE_GB: f64 = 0.5;
const NATIVE_CHILD_FLOOR_GB: f64 = 1.5;

#[derive(Default)]
pub struct AdmissionState {
    last_reservation_log: RefCell<String>,
    spend: SpendBrake,
}

/// JS `toFixed(1)`: an exact tie goes to the larger magnitude.
pub(crate) fn fixed1(v: f64) -> String {
    let quarters = v * 4.0;
    let tie = quarters.fract() == 0.0 && (quarters % 2.0).abs() == 1.0;
    let value = if tie { v + v.signum() * 1e-6 } else { v };
    format!("{value:.1}")
}

fn number(value: &Value, key: &str) -> Option<f64> {
    value.get(key).and_then(Value::as_f64)
}

struct SpendAdapter<'a>(&'a dyn Ports);

impl SpendStore for SpendAdapter<'_> {
    fn get_spend_caps(&self) -> Result<(f64, f64), String> {
        let caps = self.0.get_spend_caps().map_err(|e| e.message)?;
        Ok((number(&caps, "perTaskCents").unwrap_or(0.0), number(&caps, "perDayCents").unwrap_or(0.0)))
    }
    fn spent_24h_cents(&self) -> Result<f64, String> {
        let spend = self.0.agent_spend().map_err(|e| e.message)?;
        Ok(number(&spend, "cents24h").unwrap_or(0.0))
    }
    fn clears_at_ms(&self, cap_cents: f64) -> Result<Option<i64>, String> {
        self.0.agent_spend_clears_at(cap_cents).map_err(|e| e.message)
    }
    fn tokens_24h(&self) -> Option<f64> {
        self.0.agent_tokens_24h().ok()
    }
    fn points_per_usd(&self) -> Option<f64> {
        self.0.quota_points_per_usd()
    }
    fn log(&self, message: &str) {
        self.0.log(&crate::support::dispatcher_log_line(message), None);
    }
}

#[derive(Clone, Copy)]
struct FloorAsk<'a> {
    cleanup: bool,
    project_id: Option<&'a str>,
    price_gb: Option<f64>,
    floor_gb: Option<f64>,
    native_child: bool,
    children_here: bool,
}

struct BudgetRead {
    verdict: Value,
    sample: Value,
    share: f64,
    mem: Value,
}

struct Probes<'a> {
    engine: &'a Rc<Engine>,
    project_id: Option<&'a str>,
    /// `Some` for one sub-agent: `(price, floor, is_cli, need_gb)`.
    child: Option<ChildAsk<'a>>,
}

struct ChildAsk<'a> {
    price: f64,
    floor: Option<f64>,
    cli: bool,
    need_gb: &'a std::cell::Cell<Option<f64>>,
}

impl PreviewProbes for Probes<'_> {
    fn drain_block(&self) -> Option<String> {
        self.engine.drain_block()
    }
    fn frozen_count(&self) -> u32 {
        self.engine.ports.active_frozen_check_count()
    }
    fn floor_verdict(&self) -> Value {
        let Some(child) = &self.child else {
            return self.engine.floor_verdict(true, self.project_id, None, None, false, false);
        };
        let ask = |children_here: bool| {
            let verdict = self.engine.floor_verdict(false, None, Some(child.price), child.floor, !child.cli, children_here);
            child.need_gb.set(number(&verdict, "startGB"));
            verdict
        };
        let verdict = ask(false);
        // The first seat exemption is for a machine with nothing of ours, and
        // live sub-agents are ours (SUBAGENT-15).
        let exempt = verdict.get("memoryFirstCardExempt").and_then(Value::as_bool) == Some(true);
        let children = self.engine.ports.live_local_subagents().unwrap_or(0) > 0 || self.engine.ports.recent_subagents().unwrap_or(0) > 0;
        if !exempt || !children {
            return verdict;
        }
        let held = ask(true);
        // A window still warming up measures nothing.
        if text(&held, "kind") == Some("memory_warmup") {
            verdict
        } else {
            held
        }
    }
    fn global_cap(&self) -> Result<Value, String> {
        self.engine.ports.get_global_cap().map_err(|e| e.message)
    }
    fn project_paused(&self) -> bool {
        match (self.child.is_none(), self.project_id) {
            (true, Some(id)) if !id.is_empty() => self.engine.ports.project_paused(Some(id)).unwrap_or(false),
            _ => false,
        }
    }
    fn budget_verdict(&self, cap: &Value) -> Option<Value> {
        let (price, native_child) = match &self.child {
            Some(child) => (Some(child.price), !child.cli),
            None => (None, false),
        };
        let read = self.engine.budget_read(cap, price, None, self.project_id, native_child)?;
        Some(json!({ "verdict": read.verdict, "mem": read.mem }))
    }
}

impl Engine {
    pub fn admission_init(self: &Rc<Self>) {
        if let Err(error) = self.ports.clear_inactive_reservations_at_boot() {
            self.log_error("prenotazioni senza check non ripulite all'avvio", &crate::ports::PortError::new(error)); // allow-italian: operator log line
        }
    }

    /// The effective concurrency cap right now; infinity in "by resources" mode.
    pub fn current_cap(self: &Rc<Self>) -> f64 {
        let cap = self.ports.get_global_cap().unwrap_or_else(|_| json!({ "auto": true, "max": 3 }));
        if self.ports.cap_in_resources_mode(&cap) {
            return f64::INFINITY;
        }
        self.ports.effective_dispatch_cap(&cap, self.ports.recommended_cap())
    }

    /// An unreadable row reads as count mode: the ramp stays on.
    pub fn in_resources_mode(self: &Rc<Self>) -> bool {
        self.ports.get_global_cap().is_ok_and(|cap| self.ports.cap_in_resources_mode(&cap))
    }

    pub fn ramp_held(self: &Rc<Self>) -> bool {
        (self.clock() as f64) - self.core.shared.borrow().last_admission_at < ADMISSION_SPACING_MS as f64
    }

    /// The claim that uses a derogation says so, with the card.
    pub fn note_derogation_used(self: &Rc<Self>, task_id: &str) {
        let (floor, budget) = {
            let mut shared = self.core.shared.borrow_mut();
            (std::mem::take(&mut shared.floor_exempt_pending), std::mem::take(&mut shared.budget_exempt_pending))
        };
        if floor {
            self.log(&format!("pavimento memoria ancora sotto la riga, ma nessun lavoro di Topics è in volo: la card {task_id} passa per deroga, e il pavimento torna pieno appena è partita")); // allow-italian: operator log line
        }
        if budget {
            self.log(&format!("budget superato ma nessun agent al lavoro: il primo parte comunque (card {task_id})")); // allow-italian: operator log line
        }
    }

    pub fn card_weight_sample(self: &Rc<Self>, tree_gb: Option<f64>, cards: Vec<(String, String)>) {
        self.ports.sample_card_weights(tree_gb, &cards);
    }

    pub fn card_weight_finish(self: &Rc<Self>, task_id: &str) {
        self.ports.finish_card_weight(task_id);
    }

    pub fn card_price_for(self: &Rc<Self>, project_id: Option<&str>, dispatch_weight: Option<&str>) -> f64 {
        self.ports.card_price_gb(project_id, dispatch_weight)
    }

    /// Local turns alive on this machine: the census, not the price list.
    pub fn local_turns(self: &Rc<Self>) -> usize {
        self.core.in_flight.borrow().values().filter(|s| !crate::engine::is_node_session_key(&s.session_key)).count()
    }

    fn local_launch_entries(self: &Rc<Self>) -> Vec<(String, i64)> {
        let local: Vec<(String, i64)> = self
            .core
            .in_flight
            .borrow()
            .iter()
            .filter(|(_, slot)| !crate::engine::is_node_session_key(&slot.session_key))
            .map(|(id, slot)| (id.clone(), slot.session_at))
            .collect();
        local.into_iter().filter(|(id, _)| !self.ports.checks_off_lane(id)).collect()
    }

    fn no_check_facts(self: &Rc<Self>) -> NoCheckFacts {
        NoCheckFacts { in_flight: self.core.in_flight.borrow().keys().cloned().collect(), seat_taken: self.local_memory_seat_taken() }
    }

    /// Exempt turns are charged by their own smaller reservation, not here.
    fn regular_launch_entries(self: &Rc<Self>, cleanup: bool) -> Vec<(String, i64)> {
        if cleanup {
            self.ports.release_invalid_reservations(&self.no_check_facts());
        }
        let exempt: HashSet<String> = self.ports.exemption_task_ids().into_iter().collect();
        self.local_launch_entries().into_iter().filter(|(id, _)| !exempt.contains(id)).collect()
    }

    fn checks_in_flight(self: &Rc<Self>) -> u32 {
        self.ports.checks_running().and_then(Result::ok).unwrap_or(0)
    }

    fn untracked_exemptions(self: &Rc<Self>) -> usize {
        let in_flight = self.core.in_flight.borrow();
        self.ports.exemption_task_ids().iter().filter(|id| !in_flight.contains_key(*id)).count()
    }

    fn child_price_gb(self: &Rc<Self>) -> f64 {
        if self.ports.is_cli_runtime() {
            self.ports.reservation_for_runtime(true)
        } else {
            NATIVE_CHILD_PRICE_GB
        }
    }

    /// The `ResourceFloorVerdict` of this machine, without moving any state.
    pub fn floor_verdict(self: &Rc<Self>, cleanup_reservations: bool, project_id: Option<&str>, price_gb: Option<f64>, floor_gb: Option<f64>, native_child: bool, children_here: bool) -> Value {
        self.floor_of(FloorAsk { cleanup: cleanup_reservations, project_id, price_gb, floor_gb, native_child, children_here })
    }

    fn floor_of(self: &Rc<Self>, ask: FloorAsk) -> Value {
        let price = ask.price_gb.unwrap_or_else(|| self.card_price_for(ask.project_id, None));
        let launches = self.regular_launch_entries(ask.cleanup);
        let checks = self.checks_in_flight();
        let resources = self.in_resources_mode();
        let exempt_cards = self.ports.exemption_task_ids().len();
        let exempt_gb = self.ports.exemption_reservation_gb();
        let recent = self.ports.recent_subagents().unwrap_or(0);
        let cards_gb = if resources {
            0.0
        } else {
            let own = if ask.native_child { 0.0 } else { self.ports.card_reserved_mem_gb(&launches, self.clock()) };
            own + exempt_gb
        };
        let reserved = cards_gb + f64::from(recent) * self.child_price_gb();
        let reserved_cards = (if resources { 0 } else { launches.len() + exempt_cards }) + recent as usize;
        let spending_here = launches.len() + exempt_cards + recent as usize + checks as usize > 0;
        let ours = usize::from(self.local_memory_seat_taken()) + checks as usize + self.untracked_exemptions() > 0 || ask.children_here;
        let mut hold = json!({
            "cardGB": price,
            "reservedGB": reserved,
            "reservedCards": reserved_cards,
            "spendingHere": spending_here,
            "ourWorkRunning": ours,
        });
        if let (Some(object), Some(floor)) = (hold.as_object_mut(), ask.floor_gb) {
            object.insert("floorGB".into(), json!(floor));
        }
        self.ports.resource_block(hold).unwrap_or_else(open_floor)
    }

    /// The verdict of the tick: it moves the episode counters and logs transitions.
    pub fn admission_verdict_now(self: &Rc<Self>) -> Value {
        let verdict = self.floor_verdict(true, None, None, None, false, false);
        let start = number(&verdict, "startGB").filter(|n| n.is_finite());
        if let Some(start) = start {
            self.core.shared.borrow_mut().last_memory_start_gb = Some(start);
        }
        let held = self.ports.held_memory().filter(|h| h.get("measurable").and_then(Value::as_bool) == Some(true));
        self.ports.set_memory_wait(match (start, held) {
            (Some(need), Some(held)) => Some((need, number(&held, "heldGB").unwrap_or(0.0))),
            _ => None,
        });
        let reason = text(&verdict, "reason");
        let exempt = verdict.get("memoryFirstCardExempt").and_then(Value::as_bool) == Some(true);
        // The kind of the block, never its sentence: that carries live figures.
        let state = text(&verdict, "kind").map(str::to_string).or_else(|| exempt.then(|| "exempt".to_string()));
        let last = self.core.shared.borrow().last_admission_block.clone();
        let now = self.clock();
        if state != last {
            self.core.shared.borrow_mut().floor_exempt_pending = state.as_deref() == Some("exempt");
            let blocking = state.as_deref().is_some_and(|s| s != "exempt");
            if blocking {
                self.log(&format!("coda ferma \u{2014} {}", reason.unwrap_or("null"))); // allow-italian: operator log line
            } else if state.is_none() && last.is_some() {
                self.log("coda ripartita: le risorse sono rientrate sopra il pavimento"); // allow-italian: operator log line
            }
            let mut shared = self.core.shared.borrow_mut();
            match shared.admission_hold_since {
                None if blocking => {
                    shared.admission_hold_since = Some(now);
                    shared.admission_hold_episodes += 1;
                }
                Some(since) if !blocking => {
                    shared.admission_held_ms += (now - since).max(0);
                    shared.admission_hold_since = None;
                }
                _ => {}
            }
        }
        let mut shared = self.core.shared.borrow_mut();
        shared.last_admission_block = state;
        shared.admission_last_seen_at = now;
        drop(shared);
        verdict
    }

    /// The tick's budget verdict; `None` without a machine sample.
    fn budget_read(self: &Rc<Self>, cap: &Value, candidate_gb: Option<f64>, sample: Option<Option<Value>>, project_id: Option<&str>, native_child: bool) -> Option<BudgetRead> {
        let sample = match sample {
            Some(sample) => sample,
            None => self.ports.budget_sample(),
        }?;
        let share = self.ports.budget_share(cap);
        let core_units = self.ports.estimated_agent_cost(&self.ports.agent_cost_samples().unwrap_or_default());
        let mem_gb = self.card_price_for(project_id, None);
        let full_cost = json!({ "coreUnits": core_units, "memGB": mem_gb });
        let cost = json!({ "coreUnits": core_units, "memGB": candidate_gb.unwrap_or(mem_gb) });
        // What we already promised: an agent's cost lands minutes after launch.
        let now = self.clock();
        let launches: Vec<i64> = self.local_launch_entries().into_iter().map(|(_, at)| at).collect();
        let reserved_cpu = self.ports.reserved_core_units(&launches, &full_cost, now);
        let per_card = if native_child { Vec::new() } else { self.ports.card_reservation_per_card(&self.regular_launch_entries(true), now) };
        let reserved_memory: f64 = per_card.iter().map(|(_, gb)| gb).sum::<f64>() + self.ports.exemption_reservation_gb();
        let checks = self.checks_in_flight();
        let mut gated = sample.clone();
        let running = number(&sample, "running").unwrap_or(0.0) + f64::from(checks) + self.untracked_exemptions() as f64;
        let our_mem = number(&sample, "ourMemGB").unwrap_or(0.0).max(0.0) + self.ports.exemption_reservation_gb();
        if let Some(object) = gated.as_object_mut() {
            object.insert("running".into(), json!(running));
            object.insert("ourMemGB".into(), json!(our_mem));
            object.insert("reservedCoreUnits".into(), json!(reserved_cpu));
            object.insert("reservedMemGB".into(), json!(reserved_memory));
        }
        let gate = self.core.shared.borrow().budget_gate.clone();
        let verdict = self.ports.budget_admission_verdict(&gated, share, &cost, &gate);
        let mem = json!({
            "ourMemGB": our_mem,
            "usableMemGB": self.ports.usable_mem_gb(&gated, share),
            "reservedMemGB": reserved_memory,
            "reservedCards": per_card.len(),
        });
        if text(&verdict, "blockedBy") == Some("memory") && !per_card.is_empty() {
            let line = per_card
                .iter()
                .map(|(id, gb)| format!("{}={}", crate::support::utf16_prefix(id, 8), fixed1(*gb)))
                .collect::<Vec<_>>()
                .join(" ");
            if *self.admission.last_reservation_log.borrow() != line {
                self.ports.log_reservation(&format!("[dispatch] memory reserve {} GB for {} cards: {line}", fixed1(reserved_memory), per_card.len()));
                *self.admission.last_reservation_log.borrow_mut() = line;
            }
        }
        Some(BudgetRead { verdict, sample, share, mem })
    }

    /// `(needed, allowed)`.
    pub fn no_check_budget_decision(self: &Rc<Self>, reservation_gb: f64) -> (bool, bool) {
        let Ok(cap) = self.ports.get_global_cap() else { return (false, true) };
        if !self.ports.cap_in_resources_mode(&cap) {
            return (false, true);
        }
        // Frozen checks restart before any new card.
        if self.ports.active_frozen_check_count() > 0 {
            return (false, false);
        }
        let sample = self.ports.budget_sample();
        let normal = self.budget_read(&cap, None, Some(sample.clone()), None, false);
        let candidate = self.budget_read(&cap, Some(reservation_gb), Some(sample), None, false);
        let (Some(normal), Some(candidate)) = (normal, candidate) else { return (false, true) };
        let needed = text(&normal.verdict, "blockedBy") == Some("memory")
            && normal.verdict.get("firstAgentExempt").and_then(Value::as_bool) != Some(true);
        (needed, candidate.verdict.get("admit").and_then(Value::as_bool) == Some(true))
    }

    pub fn admission_preview(self: &Rc<Self>, project_id: Option<&str>) -> Option<Value> {
        self.ports.build_admission_preview(&Probes { engine: self, project_id, child: None })
    }

    pub fn child_admission_preview(self: &Rc<Self>) -> Option<Value> {
        let cli = self.ports.is_cli_runtime();
        let need_gb = std::cell::Cell::new(None);
        let child = ChildAsk { price: self.child_price_gb(), floor: (!cli).then_some(NATIVE_CHILD_FLOOR_GB), cli, need_gb: &need_gb };
        // `null` is how a count mode preview says yes: this door needs an answer.
        let mut answer = self
            .ports
            .build_admission_preview(&Probes { engine: self, project_id: None, child: Some(child) })
            .unwrap_or_else(|| json!({ "admit": true, "blockedBy": null, "firstAgentExempt": false, "costCoreUnits": 0 }));
        let free = self
            .ports
            .held_memory()
            .filter(|h| h.get("measurable").and_then(Value::as_bool) == Some(true))
            .and_then(|h| number(&h, "heldGB"));
        if let Some(object) = answer.as_object_mut() {
            match (free, need_gb.get()) {
                (Some(free), Some(need)) => {
                    object.insert("memoryFreeGB".into(), json!(free));
                    object.insert("memoryNeedGB".into(), json!(need));
                }
                _ => {
                    object.insert("memoryUnknown".into(), Value::Bool(true));
                }
            }
        }
        Some(answer)
    }

    /// A light card is held by the memory gates only if it would still be held
    /// at its own price.
    pub fn light_memory_pass(self: &Rc<Self>, task: &Task) -> bool {
        let project_id = task.get("projectId").and_then(Value::as_str);
        if self.card_price_for(project_id, text(task, "dispatchWeight")) >= self.card_price_for(None, None) {
            return false;
        }
        if self.spend_day_block().is_some() || text(&self.floor_verdict(false, project_id, None, None, false, false), "reason").is_some() {
            return false;
        }
        let Ok(cap) = self.ports.get_global_cap() else { return false };
        if !self.ports.cap_in_resources_mode(&cap) {
            return true;
        }
        if self.ports.active_frozen_check_count() > 0 {
            return false;
        }
        self.budget_read(&cap, None, None, project_id, false)
            .is_none_or(|read| read.verdict.get("admit").and_then(Value::as_bool) == Some(true))
    }

    /// The "by resources" hold as a sentence, moving the gate's hysteresis.
    pub fn pressure_block(self: &Rc<Self>) -> Option<String> {
        let cap = self.ports.get_global_cap().ok()?;
        if !self.ports.cap_in_resources_mode(&cap) {
            let mut shared = self.core.shared.borrow_mut();
            shared.last_pressure_axis = None;
            shared.budget_gate = "admitting".into();
            return None;
        }
        let read = self.budget_read(&cap, None, None, None, false)?;
        let frozen = self.ports.active_frozen_check_count() > 0;
        let verdict = &read.verdict;
        let admit = verdict.get("admit").and_then(Value::as_bool) == Some(true);
        let frozen_hold = admit && frozen;
        {
            let mut shared = self.core.shared.borrow_mut();
            if let Some(state) = text(verdict, "state") {
                shared.budget_gate = state.to_string();
            }
            if verdict.get("firstAgentExempt").and_then(Value::as_bool) == Some(true) && !frozen_hold {
                if !shared.first_agent_exempt_noted {
                    shared.budget_exempt_pending = true; // said by the claim that uses it
                }
                shared.first_agent_exempt_noted = true;
            } else {
                shared.first_agent_exempt_noted = false;
                shared.budget_exempt_pending = false;
            }
        }
        let axis = if frozen_hold { Some("frozen".to_string()) } else { text(verdict, "blockedBy").map(str::to_string) };
        let reason = if frozen_hold {
            Some("prima ripartono i check congelati".to_string()) // allow-italian: queue reason
        } else if admit {
            None
        } else {
            let cores = number(&read.sample, "cores").unwrap_or(0.0);
            Some(self.ports.machine_budget_message(verdict, cores, read.share, &read.mem)).filter(|s| !s.is_empty())
        };
        let last = self.core.shared.borrow().last_pressure_axis.clone();
        match (&axis, &reason) {
            (Some(axis), Some(reason)) if Some(axis) != last.as_ref() => self.log(&format!("coda in attesa per budget: {reason}")), // allow-italian: operator log line
            (None, _) if last.is_some() => self.log("coda ripartita: l'uso di Topics è rientrato nel budget"), // allow-italian: operator log line
            _ => {}
        }
        self.core.shared.borrow_mut().last_pressure_axis = reason.as_ref().and(axis);
        reason
    }

    /// `{ perTaskCents, perDayCents }`.
    pub fn spend_caps(self: &Rc<Self>) -> Value {
        json!(self.admission.spend.caps(&SpendAdapter(&*self.ports)))
    }

    pub fn spend_day_block(self: &Rc<Self>) -> Option<String> {
        self.admission.spend.day_block(&SpendAdapter(&*self.ports))
    }

    pub fn spend_day_stop(self: &Rc<Self>) -> Option<Value> {
        self.admission.spend.day_stop(&SpendAdapter(&*self.ports)).map(|stop| json!(stop))
    }

    pub fn spend_task_block(self: &Rc<Self>, spent_cents: Option<f64>, tokens: Option<f64>) -> Option<String> {
        self.admission.spend.task_block(&SpendAdapter(&*self.ports), spent_cents, tokens)
    }

    /// "The next turn does not start", once per episode.
    pub fn note_spend_hold(self: &Rc<Self>, task: &Task, cap_cents: f64) {
        let spent = task.get("agentCostCents").and_then(Value::as_f64);
        let tokens = task.get("agentTokens").and_then(Value::as_f64);
        let message = task_spend_message(spent, cap_cents, tokens, self.ports.quota_points_per_usd());
        self.note_hold(&self.core.spend_held_noted, task, &message, None);
    }

    pub fn note_pause_hold(self: &Rc<Self>, task: &Task) {
        if !self.core.project_pause_held_noted.borrow().contains(task.id()) {
            self.log(&format!("ferma: progetto in pausa per quota (card {}, progetto {})", task.id(), task.project_id())); // allow-italian: operator log line
        }
        self.note_hold(&self.core.project_pause_held_noted, task, "In pausa: limite del progetto", None); // allow-italian: card thread text
    }

    pub fn local_memory_seat_taken(self: &Rc<Self>) -> bool {
        self.core.shared.borrow().memory_seat_task_id.is_some() || self.local_turns() > 0
    }

    pub fn clear_no_check_reservation(self: &Rc<Self>, task_id: &str) {
        self.ports.clear_reservation(task_id);
    }

    pub fn release_inactive_no_check_reservations(self: &Rc<Self>) {
        self.ports.release_inactive_reservations(&self.no_check_facts());
    }

    pub fn no_check_reservation_for(self: &Rc<Self>, task: &Task) -> Option<f64> {
        self.ports.reservation_for(task, &self.no_check_facts())
    }

    pub fn restore_no_check_reservation(self: &Rc<Self>, task: &Task) -> bool {
        self.ports.restore_reservation(task)
    }

    pub fn note_no_check_exemption_start(self: &Rc<Self>, task_id: &str, attempt_id: &str, reservation_gb: f64) {
        self.ports.note_exemption_start(task_id, attempt_id, reservation_gb);
    }

    /// `noCheckExemptions.get(taskId)` of the ledger.
    pub fn no_check_exemption(self: &Rc<Self>, task_id: &str) -> Option<f64> {
        self.ports.exemption_of(task_id)
    }

    /// Seat and claim are one synchronous step: a holder outside `inFlight` and
    /// not `in_progress` is an orphan.
    pub fn release_orphan_memory_seat(self: &Rc<Self>) {
        let Some(task_id) = self.core.shared.borrow().memory_seat_task_id.clone() else { return };
        if self.core.in_flight.borrow().contains_key(&task_id) {
            return;
        }
        // A failed read must not release a live seat.
        let Ok(found) = self.ports.get(&task_id, None) else { return };
        let status = found.as_ref().and_then(|f| f.get("task")).map(|t| t.status().to_string());
        if status.as_deref() != Some("in_progress") {
            self.core.shared.borrow_mut().memory_seat_task_id = None;
        }
    }
}

fn open_floor() -> Value {
    json!({ "reason": null, "kind": null, "memoryFirstCardExempt": false })
}
