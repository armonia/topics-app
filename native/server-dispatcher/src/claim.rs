//! `task-dispatcher-claim.ts`: claim the cards of a pass and start them.
//!
//! One card at a time: the gates, then the atomic claim (`TaskStore::claim`,
//! the compare-and-set that makes two agents on one card impossible), then the
//! launch.

use std::rc::Rc;

use serde_json::{json, Value};

use crate::admission::fixed1;
use crate::api::Task;
use crate::delegated::effective_delegated_settings;
use crate::engine::Engine;
use crate::spend_cap::over_task_spend_cap;
use crate::support::{describe_intruders, js_trim, utf16_prefix, CHIP_QUEUED, EXTERNAL_SESSION_NOTE_OPENINGS, HEAVY_HOLD_MAX_MS, HELD_RESUME_REFRESH_MS, RESUME_WAIT_OPENINGS, WAITING_MEMORY};
use crate::tick::{HeavyCall, TickPlan, HEAVY_BUSY_NOTE};
use crate::types::{text, TaskExt};

#[derive(Default)]
pub struct ClaimState {}

/// Why the CAS refused a remote card.
fn remote_decline_reason(task: &Task, delegated: bool) -> String {
    let attempts = task.get("dispatchAttempts").and_then(Value::as_f64).unwrap_or(0.0);
    if delegated && attempts >= 1.0 {
        return format!("il tentativo delegato era già stato usato ({}/1)", topics_server_core::js::number(attempts)); // allow-italian: user-facing board note
    }
    "il claim ha perso una corsa con un altro tentativo nello stesso istante, si risolve da solo al giro dopo".to_string() // allow-italian: user-facing board note
}

/// The cap as the claim takes it: whole numbers stay whole, infinity is `null`.
fn cap_json(cap: f64) -> Value {
    if cap.fract() == 0.0 && cap.abs() < 9e15 {
        json!(cap as i64)
    } else {
        json!(cap)
    }
}

fn kind_of(verdict: &Value) -> Option<&str> {
    verdict.get("kind").and_then(Value::as_str)
}

impl Engine {
    fn comment(self: &Rc<Self>, task_id: &str, extra: Value) {
        let mut comment = json!({ "taskId": task_id, "author": "system", "kind": "service" });
        if let (Some(object), Value::Object(extra)) = (comment.as_object_mut(), extra) {
            object.extend(extra);
        }
        // The card may have moved: the note is best effort.
        let _ = self.ports.add_comment(comment);
    }

    pub async fn claim_pass(self: &Rc<Self>, project_id: &str, mut pass: TickPlan) {
        let mut floor_read_after_starts = 0;
        // The floor re-read once this pass has started a card.
        let mut mid_floor: Option<String> = None;
        let mut mid_kind: Option<String> = None;
        let mut started = 0;
        let settings = pass.settings.clone();
        let flag = |key: &str| settings.get(key).and_then(Value::as_bool) == Some(true);
        let todos = pass.todos.clone();

        for (index, original) in todos.iter().enumerate() {
            let mut task = original.clone();
            let id = task.id().to_string();
            if self.core.in_flight.borrow().contains_key(&id) {
                continue;
            }
            // «This Mac only» on a card still naming a node: the pin wins.
            let pin = text(&task, "machineId").map(str::to_string);
            if task.get("stayLocal").and_then(Value::as_bool) == Some(true) && pin.is_some() {
                let local = self.ports.node_ports().and_then(|n| n.local_machine_id());
                if local.is_some() && local != pin {
                    // The run left on the node dies first.
                    let lane = self.remote_lane();
                    if !lane.retire_previous_run(&task).await {
                        continue;
                    }
                    let Ok(updated) = self.ports.update(json!({ "taskId": id, "actor": "agent", "by": "dispatcher", "patch": { "machineId": null } })) else { continue };
                    self.emit(&updated);
                    if let Some(object) = task.as_object_mut() {
                        object.insert("machineId".into(), Value::Null);
                    }
                }
            }
            let Ok(delegated) = self.delegated_of(&task) else {
                // A revoked card keeps saying so: why it cannot start is already written.
                if text(&task, "dispatchError") == Some("delegated_capability_revoked") {
                    continue;
                }
                // Fail closed even if the chip cannot be written.
                if let Ok(updated) = self.ports.set_dispatch_state(json!({ "taskId": id, "state": null, "error": "delegated_capability_invalid" })) {
                    self.emit(&updated);
                }
                continue;
            };
            let spent = task.get("agentCostCents").and_then(Value::as_f64);
            if pass.per_task_cents > 0.0 && over_task_spend_cap(spent, pass.per_task_cents) {
                self.note_spend_hold(&task, pass.per_task_cents);
                continue;
            }
            // Fail open: a read error never holds a card.
            if self.ports.project_paused(task.get("projectId").and_then(Value::as_str)).unwrap_or(false) {
                self.note_pause_hold(&task);
                continue;
            }
            // A card pinned to a forbidden or full machine.
            if pass.remote_ids.contains(&id) {
                if self.reassign_from_forbidden(&task, text(&settings, "dispatchModel")) {
                    pass.remote_ids.shift_remove(&id);
                    continue;
                }
                if self.pinned_machine_drained(&task) {
                    continue;
                }
                if self.steal_queued(&task, &settings, &mut pass.overflow_round) {
                    pass.remote_ids.shift_remove(&id);
                    continue;
                }
                if self.pinned_machine_full(&task) {
                    self.queue_chip(&task, None);
                    continue;
                }
            }
            let manual = self.memory_start_selected_task(project_id).as_deref() == Some(id.as_str());
            // MACHINE-20: a declared card never starts where something is missing.
            if !pass.remote_ids.contains(&id) {
                let missing = self.local_missing(&task);
                if !missing.is_empty() {
                    if self.overflow_card_to_free_seat(&task, &settings, &mut pass.overflow_round, None) {
                        pass.remote_ids.insert(id.clone());
                    } else {
                        let why = self.capability_wait(&task, &missing);
                        self.queue_chip(&task, Some(&why));
                        continue;
                    }
                }
            }
            // A cold origin cache is "unknown", not "no origin": wait one round.
            if !pass.remote_ids.contains(&id) && !manual {
                let local = self.ports.node_ports().and_then(|n| n.local_machine_id());
                let skip: Vec<String> = task.get("overflowSkipMachines").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default();
                if self.may_leave_this_machine(&task, &settings, local.as_deref(), true)
                    && self.overflow_origin_unresolved(task.project_id())
                    && self.any_overflow_seat_elsewhere(local.as_deref(), Some(&skip))
                {
                    if let Ok(updated) = self.ports.set_dispatch_state(json!({ "taskId": id, "state": CHIP_QUEUED })) {
                        self.emit(&updated);
                    }
                    continue;
                }
            }
            // THE OVERFLOW: a free seat elsewhere beats a wait here.
            let mac_first = text(&settings, "dispatchPlacement") == Some("mac_first");
            let floor_reason = pass.resource_floor.as_deref().is_some_and(|r| !r.is_empty());
            if !pass.remote_ids.contains(&id)
                && !manual
                // Held by its floor, or by its CPU and memory budget, which a card running elsewhere does not weigh on.
                && (!mac_first || pass.memory_floor_holds || floor_reason || pass.pressure.as_deref().is_some_and(|p| !p.is_empty()))
                && self.overflow_card_to_free_seat(&task, &settings, &mut pass.overflow_round, None)
            {
                pass.remote_ids.insert(id.clone());
            }
            let remote = pass.remote_ids.contains(&id);
            let floor_kind = kind_of(&pass.floor_now).map(str::to_string);
            let floor_kind = floor_kind.as_deref();
            let first_exempt = pass.floor_now.get("memoryFirstCardExempt").and_then(Value::as_bool) == Some(true);
            let candidate = if manual || remote { None } else { self.no_check_reservation_for(&task) };
            let (budget_needed, budget_allowed) = candidate.map_or((false, false), |gb| self.no_check_budget_decision(gb));
            let exemption_day_spend = candidate.and_then(|_| self.spend_day_block());
            let exemption = candidate.is_some() && floor_kind != Some("disk") && exemption_day_spend.is_none() && budget_allowed;
            let child = self.ports.is_node_child_run(&task);
            let needs_exemption = (pass.heavy_busy && !child) || (floor_reason && floor_kind == Some("memory")) || budget_needed;
            let use_exemption = exemption && needs_exemption;
            let pressure = pass.pressure.as_deref().is_some_and(|p| !p.is_empty());
            let axis_memory = self.core.shared.borrow().last_pressure_axis.as_deref() == Some("memory");
            let memory_floor = floor_reason && matches!(floor_kind, Some("memory" | "memory_warmup"));
            let memory_hold = memory_floor || (pressure && axis_memory) || first_exempt;
            let heavy = text(&task, "dispatchWeight") == Some("heavy");
            let seat_elsewhere_taken = self.core.shared.borrow().memory_seat_task_id.as_deref().is_some_and(|seat| seat != id);
            if !remote && ((!manual && first_exempt && heavy) || (seat_elsewhere_taken && memory_hold)) {
                if pass.memory_floor_holds {
                    self.mark_memory_held(&task, pass.overflow_round.no);
                }
                self.queue_chip(&task, Some(WAITING_MEMORY));
                continue;
            }
            if pass.heavy_busy && !use_exemption && !remote && !child {
                self.note_heavy_hold(&task, HEAVY_BUSY_NOTE);
                continue;
            }
            let bypass_memory = use_exemption
                && exemption_day_spend.is_none()
                && ((floor_reason && floor_kind == Some("memory")) || (pressure && axis_memory));
            let manual_bypass = manual && matches!(floor_kind, Some("memory" | "memory_warmup"));
            // A light card waits only if it would still wait at its own price.
            let light = !remote
                && !use_exemption
                && !manual
                && ((floor_reason && floor_kind == Some("memory")) || (pressure && axis_memory))
                && self.light_memory_pass(&task);
            if remote {
                // Only a full disk and the day spend brake reach a remote card.
                let disk_full = floor_reason && floor_kind == Some("disk");
                if disk_full || (if floor_reason { self.spend_day_block().is_some() } else { pass.day_spend_block.is_some() }) {
                    self.queue_chip(&task, None);
                    continue;
                }
            } else if pass.floor_block.is_some() && !bypass_memory && !manual_bypass && !light && !(pass.heat_holds && self.heat_lets(&id)) {
                // The reason goes on the card, not only into the log. The chip
                // once, the card again when its block changes.
                let (key, reason) = pass.floor_sent.clone().unwrap_or_default();
                let sent = self.core.floor_block_sent.borrow().get(&id).cloned();
                let stale = sent.is_none_or(|sent| sent.key != key || (sent.reason != reason && self.clock() - sent.at >= HELD_RESUME_REFRESH_MS));
                if pass.memory_floor_holds {
                    self.mark_memory_held(&task, pass.overflow_round.no);
                }
                let wrote = self.queue_chip(&task, memory_floor.then_some(WAITING_MEMORY));
                if stale && !wrote && !memory_floor {
                    if let Some(fresh) = self.ports.get(&id, None).ok().flatten().and_then(|f| f.get("task").cloned()) {
                        self.emit(&fresh);
                    }
                }
                if stale || wrote {
                    let at = self.clock();
                    self.core.floor_block_sent.borrow_mut().insert(id.clone(), crate::state::FloorSent { key, reason, at });
                }
                if let (false, Some(note), Some(note_key)) = (memory_floor, pass.floor_note.as_deref().filter(|n| !n.is_empty()), pass.floor_note_key.as_deref()) {
                    if self.core.floor_held_noted.borrow().get(&id).map(String::as_str) != Some(note_key) {
                        self.core.floor_held_noted.borrow_mut().insert(id.clone(), note_key.to_string());
                        // The same slot as the resume's note.
                        self.comment(&id, json!({ "content": note, "replaces": RESUME_WAIT_OPENINGS, "once": true }));
                    }
                }
                continue;
            }
            // The ramp: the last start is too recent.
            if !remote && pass.ramp_active && self.ramp_held() {
                self.queue_chip(&task, None);
                continue;
            }
            // A card inside its grace window is claimed by its own tick.
            if self.core.grace_timers.borrow().contains_key(&id) {
                continue;
            }
            // The delivery is already on main: close the card, do not start it
            // again. Never for a card a person put back in the queue.
            if self.close_if_landed(&task, &pass.resolved.path).await {
                continue;
            }
            let reuses_blocker = task.get("reuseBlockerContext").and_then(Value::as_bool) == Some(true) && text(&task, "blockedByTaskId").is_some();
            let fan_out = if use_exemption || delegated.is_some() || remote || reuses_blocker { 1 } else { pass.fan_out };
            // N agents are N slots: the CAS counts one row per fan out.
            let reserved = self.core.shared.borrow().reserved_slots as f64;
            let claim_cap = pass.effective_cap - reserved - f64::from(pass.gate_runs) - (f64::from(fan_out) - 1.0);
            if !remote && claim_cap < 1.0 {
                let alive = self.ports.live_agents(None).ok();
                let seats = (pass.effective_cap - reserved - f64::from(pass.gate_runs)).max(0.0);
                for rest in todos.iter().skip(index) {
                    let taken = self.core.in_flight.borrow().contains_key(rest.id()) || self.core.grace_timers.borrow().contains_key(rest.id());
                    if !taken {
                        self.note_cap_full(&mut pass, rest, alive, Some((fan_out, seats)));
                    }
                }
                break;
            }
            // A heavy card under load waits and KEEPS the head of the queue,
            // else it would never run; and it says so.
            let call = pass.heavy_call.get(&id).copied();
            if call == Some(HeavyCall::Hold) {
                self.note_heavy_queue_head(&pass, &task, todos.iter().skip(index + 1));
                break;
            }
            // THE LAST LOOK before the claim, with nothing awaited in between.
            if !remote && pass.ramp_active && self.ramp_held() {
                self.queue_chip(&task, None);
                continue;
            }
            if !remote && mid_floor.is_none() && started > floor_read_after_starts {
                floor_read_after_starts = started;
                let verdict = self.admission_verdict_now();
                mid_floor = verdict.get("reason").and_then(Value::as_str).map(str::to_string);
                mid_kind = kind_of(&verdict).map(str::to_string);
            }
            let mid_holds = mid_floor.as_deref().is_some_and(|r| !r.is_empty());
            let mid_memory = mid_floor.is_some() && matches!(mid_kind.as_deref(), Some("memory" | "memory_warmup"));
            if !remote && mid_holds && !use_exemption && !(manual && mid_memory) && !light {
                self.queue_chip(&task, mid_memory.then_some(WAITING_MEMORY));
                continue;
            }
            // The light pass was granted before the await above: ask again.
            if light && !self.light_memory_pass(&task) {
                self.queue_chip(&task, Some(WAITING_MEMORY));
                continue;
            }
            let mut reserved_gb = 0.0;
            if use_exemption {
                let latest = self.no_check_reservation_for(&task);
                let floor = self.floor_verdict(true, None, None, None, false, false);
                let (needed, allowed) = latest.map_or((false, false), |gb| self.no_check_budget_decision(gb));
                let day_spend = latest.and_then(|_| self.spend_day_block());
                let kind = kind_of(&floor);
                let still_needed = pass.heavy_busy || (kind == Some("memory") && text(&floor, "reason").is_some()) || needed;
                let gb = latest.filter(|_| still_needed && allowed && kind != Some("disk") && day_spend.is_none());
                let Some(gb) = gb else {
                    let held = self.ports.exemption_task_ids();
                    if latest.is_none() && !held.is_empty() && !held.contains(&id) {
                        match self.current_machine_block() {
                            Some(block) => self.note_current_machine_block(&task, &block),
                            None => {
                                self.queue_chip(&task, None);
                            }
                        }
                    } else if pass.floor_block.is_some() || mid_holds {
                        self.queue_chip(&task, None);
                    } else if pass.heavy_busy {
                        self.note_heavy_hold(&task, HEAVY_BUSY_NOTE);
                    }
                    continue;
                };
                if !self.ports.exemption_reserve(&id, gb) {
                    self.queue_chip(&task, None);
                    continue;
                }
                if let Err(error) = self.ports.persist_reservation(&id, gb) {
                    self.clear_no_check_reservation(&id);
                    self.log_error(&format!("prenotazione senza check non persistita per {id}"), &crate::ports::PortError::new(error)); // allow-italian: operator log line
                    self.queue_chip(&task, None);
                    continue;
                }
                reserved_gb = gb;
            }
            if !remote && !pass.no_check_reservation_at_read {
                let held = self.ports.exemption_task_ids();
                if !held.is_empty() && !held.contains(&id) {
                    if let Some(block) = self.current_machine_block() {
                        self.note_current_machine_block(&task, &block);
                        continue;
                    }
                }
            }
            let take_seat = !remote && (manual || (memory_hold && (first_exempt || use_exemption)));
            if take_seat && self.local_memory_seat_taken() && self.core.shared.borrow().memory_seat_task_id.as_deref() != Some(id.as_str()) {
                if reserved_gb > 0.0 {
                    self.clear_no_check_reservation(&id);
                }
                self.queue_chip(&task, Some(WAITING_MEMORY));
                continue;
            }
            if take_seat {
                self.core.shared.borrow_mut().memory_seat_task_id = Some(id.clone());
            }
            let forced = call == Some(HeavyCall::Forced);
            let attempts_cap = if delegated.is_some() { json!(1) } else { settings.get("dispatchRetryCap").cloned().unwrap_or(Value::Null) };
            let mut args = json!({
                "taskId": id, "cap": cap_json(claim_cap), "maxAttempts": attempts_cap, "scope": "global",
                "noCheckExemption": reserved_gb > 0.0, "remote": remote,
            });
            let idle = if forced { Some(true) } else { pass.load_gate.as_ref().and_then(|g| g.get("ok")).and_then(Value::as_bool) };
            if let (Some(idle), Some(object)) = (idle, args.as_object_mut()) {
                object.insert("machineIdle".into(), idle.into());
            }
            let claimed = self.ports.claim(args);
            if !matches!(claimed, Ok(Some(_))) {
                // Release what was taken for it.
                let mut shared = self.core.shared.borrow_mut();
                if shared.memory_seat_task_id.as_deref() == Some(id.as_str()) {
                    shared.memory_seat_task_id = None;
                }
                drop(shared);
                if reserved_gb > 0.0 {
                    self.clear_no_check_reservation(&id);
                }
            }
            let claimed = match claimed {
                Ok(Some(claimed)) => claimed,
                Ok(None) => {
                    if remote {
                        // One line per episode, on the card too.
                        if self.core.remote_claim_declined_noted.borrow_mut().insert(id.clone()) {
                            let reason = remote_decline_reason(&task, delegated.is_some());
                            self.log(&format!("remote claim declined for {id} on machine {}: {reason}", task.get("machineId").and_then(Value::as_str).unwrap_or("?")));
                            self.comment(&id, json!({ "content": format!("In coda sul nodo: il claim è stato rifiutato ({reason})."), "once": true })); // allow-italian: user-facing board note
                        }
                        continue;
                    }
                    // A full cap lasts and is said; a lost race is not.
                    let alive = self.ports.live_agents(None).ok();
                    if alive.is_none_or(|alive| f64::from(alive) >= claim_cap) {
                        self.note_cap_full(&mut pass, &task, alive, None);
                    }
                    continue;
                }
                Err(error) => {
                    // The Bun tick throws here: the pass ends.
                    self.log_error(&format!("claim of {id} failed"), &error);
                    return;
                }
            };
            self.clear_grace(&id);
            if !remote && pass.heat_holds {
                self.core.heat_gate.borrow_mut().took(&id);
            }
            if !remote {
                self.note_derogation_used(&id);
            }
            // It started: every "held" episode of this card is closed.
            self.core.cap_held_noted.borrow_mut().shift_remove(&id);
            self.core.spend_held_noted.borrow_mut().shift_remove(&id);
            self.core.project_pause_held_noted.borrow_mut().shift_remove(&id);
            self.core.remote_claim_declined_noted.borrow_mut().shift_remove(&id);
            if forced {
                let since = self.core.heavy_hold_since.borrow_mut().shift_remove(&id);
                let waited = since.map_or(0, |since| (pass.now_ms - since).max(0));
                self.core.heavy_held_noted.borrow_mut().shift_remove(&id);
                let minutes = (waited as f64 / 60_000.0 + 0.5).floor() as i64;
                self.comment(
                    &id,
                    json!({ "content": format!("Parte comunque dopo {minutes} min di attesa: è un task PESANTE e la macchina non si è liberata, ma un'attesa senza fine tiene ferma tutta la coda dietro di lui. Può quindi girare accanto ad altri agenti: se rallenta, è per questo.") }), // allow-italian: card thread text
                );
            }
            self.emit(&claimed);
            if manual {
                self.comment(&id, json!({ "content": "Partita per scelta dell'utente.", "once": true })); // allow-italian: card thread text
            }
            // The ramp counts cards; a remote start leaves it alone.
            started += 1;
            if !remote {
                self.core.shared.borrow_mut().last_admission_at = self.clock() as f64;
            }
            if !pass.intruders.is_empty() {
                let content = format!(
                    "Attenzione: {} mentre parte questo agent. L'agent lavora in un worktree isolato, ma il landing su main può incrociare quel lavoro. Controlla il diff prima di approvare.", // allow-italian: card thread text
                    describe_intruders(&pass.intruders)
                );
                self.comment(&id, json!({ "replaces": EXTERNAL_SESSION_NOTE_OPENINGS, "content": content }));
            }
            let mut launch = self.launch_settings(&task, &settings);
            if let Some(policy) = &delegated {
                launch = effective_delegated_settings(&launch, policy);
            }
            let resolved = pass.resolved.clone();
            // Fired, not awaited: one board can fill several slots.
            if fan_out > 1 && resolved.project_store_id.as_deref().is_some_and(|s| !s.is_empty()) && text(&task, "agentId").is_none() {
                if fan_out < pass.want_fan_out {
                    let line = format!("Fan-out {}\u{2192}{fan_out}: tetto di concorrenza {}.", pass.want_fan_out, topics_server_core::js::number(pass.effective_cap)); // allow-italian: card thread text
                    self.comment(&id, json!({ "content": line }));
                }
                self.launch_fan_out(&id, fan_out, launch, resolved).run_on();
                continue;
            }
            if pass.fan_out_blocked && self.core.fan_out_blocked_noted.borrow_mut().insert(project_id.to_string()) {
                let n = pass.want_fan_out;
                self.comment(&id, json!({ "content": format!("Fan-out {n} ignorato: board IN-PLACE (worktree off), {n} agenti nella stessa cartella si pesterebbero. Parte un agente solo.") })); // allow-italian: card thread text
            }
            let mut with_worktree = json!({ "useWorktree": flag("dispatchUseWorktree") });
            if let (Some(object), Value::Object(rest)) = (with_worktree.as_object_mut(), launch) {
                object.extend(rest);
            }
            self.launch(&id, with_worktree, resolved).run_on();
        }
        self.prune_overflow_clocks(project_id, pass.overflow_round.no);
    }

    /// `true` when the card was closed because its delivery is already on main.
    async fn close_if_landed(self: &Rc<Self>, task: &Task, repo: &str) -> bool {
        let Some(commit) = text(task, "deliveryCommit").map(str::to_string) else { return false };
        let actor = task.get("reopenedActor").and_then(Value::as_str);
        if !self.ports.has_delivery_landed() || actor == Some("human") {
            return false;
        }
        let id = task.id().to_string();
        // Sent back by the red on main after its land: a fix on top is still owed.
        if actor == Some("system") {
            let comments = self.ports.get(&id, None).ok().flatten().and_then(|f| f.get("comments").and_then(Value::as_array).cloned()).unwrap_or_default();
            let mut reopened = self.ports.reopened_by_main_red(&comments);
            if reopened {
                if let Some(red) = self.ports.main_is_red(repo) {
                    reopened = red.await.unwrap_or(true);
                }
            }
            if reopened {
                return false;
            }
        }
        let Some(asked) = self.ports.delivery_landed(repo, &commit, text(task, "deliveryBranch")) else { return false };
        let landed = match asked.await {
            Ok(landed) => landed,
            Err(error) => {
                self.log_error(&format!("sonda del commit di consegna fallita per {id}"), &error); // allow-italian: operator log line
                None
            }
        };
        // Only `true` closes: not knowing must not throw work away.
        if landed != Some(true) {
            return false;
        }
        let reason = format!("il lavoro consegnato ({}) è già dentro main: niente da rifare, la card si chiude invece di ripartire", utf16_prefix(js_trim(&commit), 8)); // allow-italian: card thread text
        let closed = match self.ports.settle_landed(json!({ "taskId": id, "by": "system", "reason": reason })) {
            Ok(Some(closed)) => {
                self.emit(&closed);
                closed.status() == "done"
            }
            Ok(None) => false,
            Err(error) => {
                self.log_error(&format!("chiusura della card già atterrata fallita per {id}"), &error); // allow-italian: operator log line
                false
            }
        };
        // Only a card that really closed: a parent with open steps goes on.
        if closed {
            if let Some(stop) = self.ports.stop_card_processes(&id) {
                if let Err(error) = stop.await {
                    self.log_error(&format!("chiusura dei processi della card atterrata fallita per {id}"), &error); // allow-italian: operator log line
                }
            }
        }
        closed
    }

    fn note_heavy_queue_head<'a>(self: &Rc<Self>, pass: &TickPlan, task: &Task, rest: impl Iterator<Item = &'a Task>) {
        let behind = rest.filter(|t| !self.core.in_flight.borrow().contains_key(t.id()) && !self.core.grace_timers.borrow().contains_key(t.id())).count();
        let gate = pass.load_gate.clone().unwrap_or(Value::Null);
        let load = fixed1(gate.get("load1").and_then(Value::as_f64).unwrap_or(0.0));
        let cores = topics_server_core::js::number(gate.get("cores").and_then(Value::as_f64).unwrap_or(0.0));
        let measure = if gate.get("own").and_then(Value::as_bool) == Some(true) {
            format!("i nostri agenti stanno usando {load} core su {cores}") // allow-italian: card thread text
        } else {
            format!("la macchina è carica (load {load} su {cores} core)") // allow-italian: card thread text
        };
        let plug = if behind > 0 {
            format!(" Intanto tiene ferma la coda: {behind} task dietro di lui non partono finché non parte questo.") // allow-italian: card thread text
        } else {
            String::new()
        };
        let minutes = HEAVY_HOLD_MAX_MS / 60_000;
        self.note_heavy_hold(task, &format!("In coda: questo task è PESANTE e {measure}. Parte da solo appena si libera, e comunque entro {minutes} min.{plug}")); // allow-italian: card thread text
    }

    /// The board's launch settings as the launch reads them.
    fn launch_settings(self: &Rc<Self>, task: &Task, settings: &Value) -> Value {
        let board_model = settings.get("dispatchModel").and_then(Value::as_str).filter(|m| !m.is_empty() && *m != "auto");
        let routing = task.get("topicsRouting").and_then(Value::as_bool).or_else(|| settings.get("dispatchTopicsRouting").and_then(Value::as_bool));
        let topics_routing = self.ports.effective_topics_routing(routing, task.model().or(board_model), "task", text(task, "createdAt"));
        let mut launch = json!({
            "timeoutMin": settings.get("dispatchTimeoutMin"),
            "idleMin": settings.get("dispatchIdleMin"),
            "effort": settings.get("dispatchEffort"),
            "mcp": settings.get("dispatchMcp"),
            "topicsRouting": topics_routing,
            // MSEL-06: the stored value travels too, `null` included.
            "topicsRoutingStored": routing,
        });
        if let (Some(model), Some(object)) = (board_model, launch.as_object_mut()) {
            object.insert("model".into(), model.into());
        }
        launch
    }
}

/// Tests that start a card go through `launch` (another part of the crate).
#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use serde_json::{json, Value};

    use crate::fake::{with_engine, Fake};
    use crate::overflow::OverflowRound;
    use crate::ports_overflow::FakeOverflow;
    use crate::ports_remote::Bridge;
    use crate::ports_tick::FakeMachine;

    async fn settle() {
        for _ in 0..10 {
            tokio::task::yield_now().await;
        }
    }

    fn comments(fake: &Fake, id: &str) -> Vec<String> {
        let state = fake.state();
        state.comments.get(id).into_iter().flatten().filter_map(|c| c["content"].as_str().map(str::to_string)).collect()
    }

    #[test]
    fn two_engines_and_a_restart_start_each_card_once() {
        with_engine(Fake::new(), |first, fake| async move {
            fake.add_card("a", "p", json!({}));
            fake.add_card("b", "p", json!({}));
            let second = crate::engine::Engine::new(fake.clone());
            tokio::join!(first.tick("p"), second.tick("p"));
            settle().await;
            // A restart in the middle: a new engine with empty memory on the same rows.
            drop((first, second));
            let restarted = crate::engine::Engine::new(fake.clone());
            restarted.tick("p").await;
            settle().await;
            assert_eq!(fake.state().turns.len(), 2);
            for id in ["a", "b"] {
                assert_eq!(fake.card(id)["dispatchAttempts"], 1);
                assert_eq!(fake.card(id)["status"], "in_progress");
            }
        });
    }

    #[test]
    fn a_full_cap_is_said_once_and_loses_no_card() {
        with_engine(Fake::new(), |engine, fake| async move {
            fake.state().global_cap = json!({ "auto": false, "max": 1 });
            fake.add_card("a", "p", json!({}));
            fake.add_card("b", "p", json!({}));
            for _ in 0..3 {
                engine.tick("p").await;
                settle().await;
            }
            assert_eq!(fake.state().turns.len(), 1);
            assert_eq!(comments(&fake, "b").len(), 1);
            assert_eq!(fake.card("b")["status"], "todo");
            assert_eq!(fake.card("b")["dispatchAttempts"], 0);
        });
    }

    #[test]
    fn a_heavy_weight_read_at_launch_requeues_once_without_spending_an_attempt() {
        with_engine(Fake::new(), |engine, fake| async move {
            fake.add_card("a", "p", json!({ "status": "in_progress", "dispatchAttempts": 1, "assignedTopicId": "t" }));
            let card = fake.card("a");
            assert!(engine.absorb_weight(&card, Some("heavy")));
            let card = fake.card("a");
            assert_eq!((&card["status"], &card["dispatchAttempts"]), (&json!("todo"), &json!(0)));
            assert!(!engine.absorb_weight(&card, Some("heavy")));
            assert!(!engine.absorb_weight(&card, Some("light")));
            assert_eq!(fake.card("a")["dispatchWeight"], "heavy");
        });
    }

    fn fake_with_node() -> Arc<Fake> {
        let fake = Fake::new();
        let machine = fake.other::<FakeMachine>();
        let mut readings = machine.readings();
        readings.node = Some(Arc::new(Bridge::new(|name, _| match name {
            "local_machine_id" => json!({ "ok": "mac" }),
            "base_url_of" => json!({ "ok": "http://node" }),
            "origin_url_of" => json!({ "ok": "git@github.com:o/r.git" }),
            _ => json!({ "ok": Value::Null }),
        })));
        readings.machines = Some(vec![json!({ "id": "pc", "name": "PC", "kind": "node", "online": true, "slots": 1 })]);
        drop(readings);
        fake.other::<FakeOverflow>().knobs().eligible = true;
        fake
    }

    #[test]
    fn a_card_overflows_once_and_the_full_seat_takes_no_second_one() {
        with_engine(fake_with_node(), |engine, fake| async move {
            fake.add_card("a", "p", json!({}));
            fake.add_card("b", "p", json!({}));
            let settings = fake.state().board_settings.clone();
            let mut round = OverflowRound::default();
            // The origin is unknown in the first round: nothing moves on a guess.
            assert!(!engine.overflow_card_to_free_seat(&fake.card("a"), &settings, &mut round, None));
            settle().await;
            assert!(engine.overflow_card_to_free_seat(&fake.card("a"), &settings, &mut round, None));
            assert!(engine.is_remote_task(&fake.card("a")));
            assert!(!engine.overflow_card_to_free_seat(&fake.card("b"), &settings, &mut round, None));
            assert_eq!((round.moved, engine.machine_load("pc")), (1, 1.0));
            assert!(engine.pinned_machine_full(&fake.card("b")) || fake.card("b")["machineId"].is_null());
            assert_eq!(comments(&fake, "a"), vec!["moved to PC"]);
        });
    }

    /// Ticks a «Mac first» board once its card's origin is known.
    fn mac_first_machine(pressure: Option<&'static str>) -> Value {
        let fake = fake_with_node();
        if let Some(settings) = fake.state().board_settings.as_object_mut() {
            settings.insert("dispatchPlacement".into(), json!("mac_first"));
            settings.insert("autoDispatch".into(), json!(true));
        }
        *fake.other::<crate::fake::FakeRules>().0.lock().expect("rules") = Some(Arc::new(move |name: &str, _| (name == "machineTurnsFull").then(|| json!(pressure))));
        let seen = Arc::new(std::sync::Mutex::new(Value::Null));
        let out = seen.clone();
        with_engine(fake, |engine, fake| async move {
            fake.add_card("a", "p", json!({}));
            for _ in 0..2 {
                engine.tick("p").await;
                settle().await;
            }
            *out.lock().expect("card") = fake.card("a")["machineId"].clone();
        });
        let machine = seen.lock().expect("card").clone();
        machine
    }

    #[test]
    fn a_mac_first_card_takes_a_seat_elsewhere_while_the_mac_is_over_its_budget() {
        assert_eq!(mac_first_machine(None), Value::Null);
        assert_eq!(mac_first_machine(Some("il Mac è pieno")), json!("pc"));
    }

    #[test]
    fn a_resume_with_no_pushed_branch_stays_here() {
        with_engine(fake_with_node(), |engine, fake| async move {
            fake.add_card("a", "p", json!({ "status": "in_progress" }));
            let settings = fake.state().board_settings.clone();
            let mut round = OverflowRound::default();
            assert!(!engine.overflow_card_to_free_seat(&fake.card("a"), &settings, &mut round, Some("  ")));
            assert!(fake.card("a")["machineId"].is_null());
        });
    }

    /// @covers BOARD-POLICY-02
    #[test]
    fn a_floor_episode_is_counted_and_logged_once() {
        with_engine(Fake::new(), |engine, fake| async move {
            fake.other::<FakeMachine>().readings().floor = Some(json!({ "reason": "Memoria quasi finita", "kind": "memory", "memoryFirstCardExempt": false })); // allow-italian: fixture
            fake.add_card("a", "p", json!({}));
            for _ in 0..3 {
                engine.tick("p").await;
            }
            assert_eq!(engine.core.shared.borrow().admission_hold_episodes, 1);
            assert_eq!(fake.state().logs.iter().filter(|l| l.contains("coda ferma")).count(), 1);
            assert_eq!(fake.card("a")["dispatchError"], "waiting-memory");
            fake.other::<FakeMachine>().readings().floor = None;
            engine.tick("p").await;
            settle().await;
            assert_eq!(engine.core.shared.borrow().admission_hold_since, None);
            assert_eq!(fake.state().turns.len(), 1);
        });
    }

    /// @covers KANBAN-97
    #[test]
    fn two_presses_of_start_anyway_start_one_agent() {
        with_engine(Fake::new(), |engine, fake| async move {
            fake.other::<FakeMachine>().readings().floor = Some(json!({ "reason": "Memoria quasi finita", "kind": "memory", "memoryFirstCardExempt": false })); // allow-italian: fixture
            fake.add_card("a", "p", json!({ "dispatchState": "queued", "dispatchError": "waiting-memory" }));
            fake.add_card("b", "p", json!({ "dispatchState": "queued", "dispatchError": "waiting-memory" }));
            let (first, second, other) = tokio::join!(engine.start_anyway("p", "a"), engine.start_anyway("p", "a"), engine.start_anyway("p", "b"));
            settle().await;
            assert!(first.ok && second.ok);
            assert_eq!(other.code.as_deref(), Some("memory_slot_busy"));
            assert_eq!(fake.state().turns.len(), 1);
            assert_eq!(engine.start_anyway("p", "missing").await.code.as_deref(), Some("not_found"));
        });
    }
}
