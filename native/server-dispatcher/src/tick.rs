//! `task-dispatcher-tick.ts`: one pass over one board.

use std::rc::Rc;

use indexmap::{IndexMap, IndexSet};
use serde_json::{json, Value};
use topics_server_core::js;

use crate::api::Task;
use crate::core::Delegation;
use crate::engine::Engine;
use crate::overflow::OverflowRound;
use crate::ports::{PortResult, ResolvedProject};
use crate::ports_tick::ProjectHost;
use crate::support::{describe_intruders, dispatcher_log_line, hold_key, is_mirror_card, utf16_prefix, CHIP_BLOCKED, CHIP_FAILED, CHIP_QUEUED, DEFAULT_RETRY_CAP, EXTERNAL_SESSION_NOTE_OPENINGS, HEAVY_HOLD_MAX_MS};
use crate::types::{text, TaskExt};

/// `UNASSIGNED_PROJECT_ID`, `MAX_FANOUT` and `UNRESOLVED_PROJECT_PARK_REASON`.
const UNASSIGNED_PROJECT_ID: &str = "_none";
const MAX_FANOUT: f64 = 5.0;
const UNRESOLVED_PROJECT_PARK_REASON: &str = "Avvio automatico fermato: la cartella del progetto di questa board non si trova. La card torna in Todo da sola appena si ritrova."; // allow-italian: stored reason, matched by value
pub(crate) const HEAVY_BUSY_NOTE: &str = "In coda: c'è un task PESANTE al lavoro e si prende la macchina da solo. Riparto appena ha finito. Non devi fare nulla."; // allow-italian: card thread text

#[derive(Default)]
pub struct TickState {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HeavyCall {
    Go,
    /// Heavy, no room: waits and keeps the head of the queue.
    Hold,
    /// Waited past the ceiling: starts anyway.
    Forced,
}

/// What `prepare_pass` reads once and `claim_pass` consumes.
pub struct TickPlan {
    pub settings: Value,
    pub resolved: ResolvedProject,
    pub todos: Vec<Task>,
    pub remote_ids: IndexSet<String>,
    pub effective_cap: f64,
    pub per_task_cents: f64,
    pub day_spend_block: Option<String>,
    pub fan_out: u32,
    pub want_fan_out: u32,
    pub fan_out_blocked: bool,
    pub gate_runs: u32,
    /// `ResourceFloorVerdict`.
    pub floor_now: Value,
    pub resource_floor: Option<String>,
    pub pressure: Option<String>,
    pub floor_block: Option<String>,
    /// The block is the heat's: a card can wait it out.
    pub heat_holds: bool,
    pub floor_note: Option<String>,
    pub floor_note_key: Option<String>,
    /// `(key, reason)` of the block held cards are sent with.
    pub floor_sent: Option<(String, String)>,
    pub memory_floor_holds: bool,
    pub heavy_busy: bool,
    pub heavy_call: IndexMap<String, HeavyCall>,
    pub load_gate: Option<Value>,
    pub now_ms: i64,
    pub intruders: Vec<(String, Option<String>)>,
    pub no_check_reservation_at_read: bool,
    pub ramp_active: bool,
    pub overflow_round: OverflowRound,
    /// `capacity().reason`, read at most once per pass.
    pub why_full: Option<Option<String>>,
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn flag(value: &Value, key: &str) -> bool {
    value.get(key).is_some_and(truthy)
}

fn attempts_of(task: &Task) -> f64 {
    task.get("dispatchAttempts").and_then(Value::as_f64).unwrap_or(0.0)
}

fn deferred(task: &Task, now_iso: &str) -> bool {
    text(task, "dispatchDeferredUntil").is_some_and(|until| until > now_iso)
}

impl Engine {
    pub async fn tick(self: &Rc<Self>, project_id: &str) {
        if let Some(pass) = self.prepare_pass(project_id).await {
            self.claim_pass(project_id, pass).await;
        }
        self.notify_memory_queue();
    }

    fn todos_of(self: &Rc<Self>, project_id: &str) -> PortResult<Vec<Task>> {
        // Root cards only: a step is its parent's checklist, never claimed alone.
        let all = self.ports.list(json!({ "scope": "project", "projectId": project_id, "status": "todo", "rootsOnly": true }))?;
        if self.ports.is_active() {
            return Ok(all);
        }
        // A secondary server still runs the mirror cards its primary sends.
        Ok(all.into_iter().filter(|t| is_mirror_card(Some(t))).collect())
    }

    /// A todo card whose chat is gone and whose attempts are spent: with work on it,
    /// it is reviewed; with none, it waits for a person. True when the card moved.
    fn hand_over_spent_binding(self: &Rc<Self>, task: &Task) -> bool {
        let work = ["deliveryBranch", "priorBranch", "deliveryCommit"].iter().find_map(|key| text(task, key).filter(|v| !v.is_empty()));
        let reason = match work {
            Some(work) => format!("Il topic dell'agent precedente non esiste più e i tentativi sono finiti, ma c'è già del lavoro in {work}. Manca il controllo: guardalo e decidi se unirlo o rimandarlo."), // allow-italian: card thread text
            None => "Il topic dell'agent precedente non esiste più, i tentativi sono finiti e non c'è nessuna consegna. Serve una persona: la card riparte solo se la rimetti in Todo.".to_string(), // allow-italian: card thread text
        };
        // With work the card stays put for the review move below; with none it leaves the queue.
        let args = match work {
            Some(_) => json!({ "taskId": task.id(), "requeue": false, "keepInTodo": true, "reason": reason }),
            None => json!({ "taskId": task.id(), "requeue": false, "parkState": CHIP_BLOCKED, "reason": reason }),
        };
        if let Err(error) = self.release_and_emit(args, true) {
            self.log_error(&format!("heal dead binding failed for {}", task.id()), &error);
            return false;
        }
        if work.is_some() {
            match self.ports.deliver_to_review_by_system(json!({ "taskId": task.id(), "reason": "", "cause": "retries_exhausted" })) {
                Ok(delivered) => self.emit(&delivered),
                Err(error) => self.log_error(&format!("deliverToReviewBySystem failed for {}", task.id()), &error),
            }
        }
        true
    }

    fn unblocked(self: &Rc<Self>, task: &Task) -> bool {
        self.ports.is_dispatch_blocked(task.id()).is_ok_and(|blocked| !blocked)
    }

    fn untaken(self: &Rc<Self>, task_id: &str) -> bool {
        !self.core.in_flight.borrow().contains_key(task_id) && !self.core.grace_timers.borrow().contains_key(task_id)
    }

    pub async fn prepare_pass(self: &Rc<Self>, project_id: &str) -> Option<TickPlan> {
        // Before any return: a round that ends early held nothing by memory.
        let overflow_round_no = self.begin_overflow_round(project_id);
        self.release_inactive_no_check_reservations();
        self.release_orphan_memory_seat();
        // Cards with no project wait quietly: they have no directory.
        if project_id == UNASSIGNED_PROJECT_ID {
            return None;
        }
        // Before anything is read: a pull request merged since the last pass frees its card in this one.
        self.check_pr_waits(project_id).await;
        let settings = match self.ports.get_board_settings(project_id) {
            Ok(settings) => settings,
            Err(error) => {
                self.log_error(&format!("getBoardSettings failed for {project_id}"), &error);
                return None;
            }
        };
        let draining = self.core.shared.borrow().draining.as_deref().is_some_and(|r| !r.is_empty());
        if !flag(&settings, "autoDispatch") || draining || flag(&settings, "dispatchPaused") {
            return None;
        }
        if flag(&settings, "nightMode") {
            let decision = self.evaluate_night(&settings).decision;
            let reason = decision.get("reason").and_then(Value::as_str).unwrap_or("null").to_string();
            match text(&decision, "action") {
                Some("expire") => {
                    self.log(&format!("modalità notturna spenta su {project_id}: {reason}")); // allow-italian: operator log line
                    if let Err(error) = self.ports.update_board_settings(project_id, json!({ "nightMode": false })) {
                        self.log_error(&format!("spegnimento della modalità notturna fallito su {project_id}"), &error); // allow-italian: operator log line
                    }
                    return None;
                }
                Some("wait") => {
                    self.log(&format!("modalità notturna in attesa su {project_id}: {reason}")); // allow-italian: operator log line
                    return None;
                }
                _ => {}
            }
        }
        let resolved = self.ports.resolve_project(project_id);

        let list = |what: &str| match self.todos_of(project_id) {
            Ok(todos) => Some(todos),
            Err(error) => {
                self.log_error(&format!("{what} for {project_id}"), &error);
                None
            }
        };
        let mut todos = list("list todo failed")?;
        let retry_cap = settings.get("dispatchRetryCap").and_then(Value::as_f64).unwrap_or(f64::from(DEFAULT_RETRY_CAP));
        // A todo card still bound to a topic that is gone would never dispatch.
        let mut healed = false;
        for task in &todos {
            let Some(topic) = task.assigned_topic_id() else { continue };
            if self.ports.topic_exists(topic) != Some(false) {
                continue;
            }
            if attempts_of(task) >= retry_cap {
                // No attempt left: «it restarts» would be followed at once by «failed».
                healed |= self.hand_over_spent_binding(task);
                continue;
            }
            let args = json!({ "taskId": task.id(), "requeue": true, "reason": "Il topic dell'agent precedente non esiste più (ripulito): binding morto azzerato, il task riparte." }); // allow-italian: card thread text
            match self.release_and_emit(args, true) {
                Ok(_) => healed = true,
                Err(error) => self.log_error(&format!("heal dead binding failed for {}", task.id()), &error),
            }
        }
        if healed {
            todos = list("re-list after heal failed")?;
        }
        if let Some(manual) = self.memory_start_selected_task(project_id) {
            todos.retain(|t| t.id() == manual);
        }
        // A scheduled run outside Topics works it: not part of this queue.
        todos.retain(|t| !flag(t, "scheduled"));
        // Taken by a person, or its work is a person's (KANBAN-RECON-03): no chip, no claim, no parking.
        todos.retain(|t| !self.held_by_a_person(t.id()));
        let now_iso = js::iso_time(self.clock());
        // Ready now: a card inside its wait window, or blocked, has not failed.
        let ready = |t: &Task| t.assigned_topic_id().is_none() && !flag(t, "scheduled") && !deferred(t, &now_iso) && self.unblocked(t);
        // The card's lifetime ceiling (launches, spend).
        let launchable: Vec<Task> = todos.iter().filter(|t| ready(t) && self.untaken(t.id())).cloned().collect();
        let over_cap = self.ports.stop_cards_over_cap(&launchable);
        if !over_cap.is_empty() {
            todos.retain(|t| !over_cap.iter().any(|id| id == t.id()));
        }
        // A spent attempt budget never retries: say so on the card, once.
        let exhausted: Vec<Task> = todos.iter().filter(|t| ready(t) && attempts_of(t) >= retry_cap && t.dispatch_state() != Some(CHIP_FAILED)).cloned().collect();
        let mut told_exhausted = false;
        for task in &exhausted {
            if !self.untaken(task.id()) {
                continue;
            }
            let spent = js::number(attempts_of(task));
            let reason = format!(
                "{spent} tentativi senza esito (budget {spent}/{}): i turni si sono chiusi \
senza arrivare in review, quindi il task non riparte da solo e resta qui, fermo. Rimettilo in Todo per ridargli i tentativi. \
Il motivo di ogni tentativo è nel thread, in fondo.", // allow-italian: user-facing board comment
                js::number(retry_cap)
            );
            let args = json!({ "taskId": task.id(), "requeue": false, "parkState": CHIP_FAILED, "keepInTodo": true, "reason": reason });
            // The card may have moved.
            if self.release_and_emit(args, !told_exhausted).is_ok() {
                told_exhausted = true;
            }
        }
        self.give_back_mut(&mut todos);
        todos.retain(|t| t.assigned_topic_id().is_none() && attempts_of(t) < retry_cap);
        // Deferral and dependency gates, the same predicates the claim CAS applies.
        todos.retain(|t| !deferred(t, &now_iso));
        todos.retain(|t| self.unblocked(t));
        let mut eligible = Vec::with_capacity(todos.len());
        for mut task in todos {
            let mut wait = self.task_plan_wait(&task, self.model_on_board(&task, &settings).as_deref(), true, false);
            // A wall of days moves the card to an engine with quota.
            if wait.as_ref().is_some_and(|w| self.on_wall_mut(&mut task, w) == Some("moved")) {
                wait = self.task_plan_wait(&task, self.model_on_board(&task, &settings).as_deref(), true, false);
            }
            let Some(wait) = wait else {
                self.core.plan_held_noted.borrow_mut().shift_remove(task.id());
                eligible.push(task);
                continue;
            };
            // The line BEFORE the chip: the note writes the chip with no reason.
            if wait.asks_a_person {
                self.note_hold(&self.core.plan_held_noted, &task, &wait.reason, wait.slot.as_deref());
            }
            if let Err(error) = self.mark_plan_wait(&task, &wait.reason) {
                self.log_error(&format!("mark of the plan wait on {} failed", task.id()), &error);
                return None;
            }
        }
        let mut todos = eligible;
        // Priority is the queue discipline, age breaks ties.
        todos.sort_by(|a, b| b.priority().total_cmp(&a.priority()).then_with(|| text(a, "createdAt").cmp(&text(b, "createdAt"))));

        let Some(resolved) = resolved else {
            self.log(&format!("cannot resolve project path for board {project_id}"));
            // One cause for the whole board: park each, announce the first only.
            let mut announced = false;
            for task in &todos {
                if !self.untaken(task.id()) {
                    continue;
                }
                let args = json!({ "taskId": task.id(), "requeue": false, "parkState": CHIP_BLOCKED, "reason": UNRESOLVED_PROJECT_PARK_REASON });
                if self.release_and_emit(args, !announced).is_ok() {
                    announced = true;
                }
            }
            return None;
        };

        // Which todos run on another machine, read once per tick.
        let remote_ids: IndexSet<String> = todos.iter().filter(|t| self.is_remote_task(t)).map(|t| t.id().to_string()).collect();
        let remote = |t: &Task| remote_ids.contains(t.id());
        // Somebody else is already working this repo.
        let intruders: Vec<(String, Option<String>)> = self
            .ports
            .external_sessions_at(&resolved.path)
            .unwrap_or_default()
            .iter()
            .map(|s| (s.get("cwd").and_then(Value::as_str).unwrap_or("").to_string(), s.get("branch").and_then(Value::as_str).map(str::to_string)))
            .collect();
        if !intruders.is_empty() && !flag(&settings, "dispatchUseWorktree") {
            // In place, the agent would edit the person's working tree: hold.
            for task in &todos {
                if remote(task) || !self.untaken(task.id()) || !self.core.externally_held_noted.borrow_mut().insert(task.id().to_string()) {
                    continue;
                }
                let Ok(updated) = self.ports.set_dispatch_state(json!({ "taskId": task.id(), "state": CHIP_QUEUED })) else { continue };
                self.emit(&updated);
                let content = format!(
                    "Dispatch in attesa: {} e questa board lavora IN-PLACE (isolamento worktree off). Il task riparte da solo appena il repo torna libero. Non devi fare nulla.", // allow-italian: card thread text
                    describe_intruders(&intruders)
                );
                let _ = self.ports.add_comment(json!({ "taskId": task.id(), "author": "system", "kind": "service", "replaces": EXTERNAL_SESSION_NOTE_OPENINGS, "content": content }));
            }
            todos.retain(|t| remote(t));
            if todos.is_empty() {
                return None;
            }
        }
        // Not holding: forget the episode so a future hold notes again.
        for task in &todos {
            self.core.externally_held_noted.borrow_mut().shift_remove(task.id());
        }

        // The same two predicates the claim CAS applies in silence, explained here.
        let heavy_busy = match self.ports.has_heavy_in_flight() {
            Ok(busy) => busy,
            Err(error) => {
                self.log_error("lettura dei task pesanti in volo fallita", &error); // allow-italian: operator log line
                false
            }
        };
        let load_gate = self.heavy_load_gate();
        let eligible_no_check = heavy_busy
            && todos.iter().any(|t| !self.core.in_flight.borrow().contains_key(t.id()) && !remote(t) && self.no_check_reservation_for(t).is_some());
        let child_passes = |t: &Task| remote(t) || self.ports.is_node_child_run(t);
        // A local card that may take a free seat elsewhere goes on to the claim.
        let local_id = if heavy_busy { self.ports.node_ports().and_then(|n| n.local_machine_id()) } else { None };
        let may_leave = |t: &Task| {
            let skip: Vec<String> = t.get("overflowSkipMachines").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default();
            heavy_busy
                && !remote(t)
                && self.may_leave_this_machine(t, &settings, local_id.as_deref(), false)
                && self.any_overflow_seat_elsewhere(local_id.as_deref(), Some(&skip))
        };
        let eligible_child = heavy_busy && todos.iter().any(|t| !self.core.in_flight.borrow().contains_key(t.id()) && self.ports.is_node_child_run(t));
        if heavy_busy && !eligible_no_check && !eligible_child {
            // A heavy turn takes this machine whole. Out BEFORE the load clock
            // starts: this wait has no ceiling, the load wait has one.
            let leaving: IndexSet<String> = todos.iter().filter(|t| may_leave(t)).map(|t| t.id().to_string()).collect();
            for task in &todos {
                if !child_passes(task) && !leaving.contains(task.id()) {
                    self.note_heavy_hold(task, HEAVY_BUSY_NOTE);
                }
            }
            todos.retain(|t| child_passes(t) || leaving.contains(t.id()));
            if todos.is_empty() {
                return None;
            }
        }
        let now_ms = self.clock();
        // Remote cards first: the local gates below stop the whole pass.
        let (mut ordered, local): (Vec<Task>, Vec<Task>) = todos.into_iter().partition(|t| remote(t));
        ordered.extend(local);
        let todos = ordered;
        // The brake's call, once per tick and card: the wait has a duration.
        let mut heavy_call = IndexMap::new();
        let gate_open = load_gate.as_ref().and_then(|g| g.get("ok")).and_then(Value::as_bool) != Some(false);
        for task in &todos {
            let id = task.id().to_string();
            let heavy = text(task, "dispatchWeight") == Some("heavy");
            if heavy_busy && !child_passes(task) {
                heavy_call.insert(id, if heavy { HeavyCall::Hold } else { HeavyCall::Go });
                continue;
            }
            if !heavy || gate_open || child_passes(task) {
                self.core.heavy_hold_since.borrow_mut().shift_remove(&id);
                heavy_call.insert(id, HeavyCall::Go);
                continue;
            }
            let since = self.core.heavy_hold_since.borrow().get(&id).copied();
            let call = match since {
                None => {
                    self.core.heavy_hold_since.borrow_mut().insert(id.clone(), now_ms);
                    HeavyCall::Hold
                }
                Some(since) if now_ms - since >= HEAVY_HOLD_MAX_MS => HeavyCall::Forced,
                Some(_) => HeavyCall::Hold,
            };
            heavy_call.insert(id, call);
        }
        if !heavy_busy {
            for task in &todos {
                if heavy_call.get(task.id()) != Some(&HeavyCall::Hold) {
                    self.core.heavy_held_noted.borrow_mut().shift_remove(task.id());
                }
            }
        }

        // One machine wide budget across every board.
        let effective_cap = self.current_cap();
        let ramp_active = self.in_resources_mode();
        // Pre-review check runs take slots too.
        let gate_runs = self.ports.checks_running().and_then(Result::ok).unwrap_or(0);
        let fan_out_off = !self.ports.has_attempts() || !self.ports.has_worktrees();
        let wanted = settings.get("dispatchFanOut").and_then(Value::as_f64).unwrap_or(1.0);
        let want_fan_out = if fan_out_off { 1 } else { wanted.min(MAX_FANOUT).max(1.0) as u32 };
        let fan_out_blocked = want_fan_out > 1 && !flag(&settings, "dispatchUseWorktree");
        let reserved = self.core.shared.borrow().reserved_slots;
        let free_slots = (effective_cap - reserved as f64 - f64::from(gate_runs)).max(1.0);
        let fan_out = if fan_out_blocked { 1 } else { f64::from(want_fan_out).min(free_slots) as u32 };
        // The floor and the bill, then the pressure only if neither holds.
        let floor_now = self.admission_verdict_now();
        let resource_floor = floor_now.get("reason").and_then(Value::as_str).map(str::to_string);
        let day_spend_block = if resource_floor.is_some() { None } else { self.spend_day_block() };
        // The turn ceiling counts chats too, so a new card waits for them as well.
        let hot = self.ports.machine_hot();
        let pressure = if resource_floor.is_some() || day_spend_block.is_some() { None } else { self.pressure_block().or_else(|| hot.clone()).or_else(|| self.ports.machine_turns_full()) };
        let floor_block = resource_floor.clone().or_else(|| day_spend_block.clone()).or_else(|| pressure.clone()).filter(|b| !b.is_empty());
        let heat_holds = pressure.is_some() && pressure == hot;
        {
            let mut gate = self.core.heat_gate.borrow_mut();
            gate.holds_queue = heat_holds;
            if hot.is_none() {
                gate.cooled();
            } else if heat_holds {
                // The heat's wait has a ceiling: it starts here for every card it holds.
                todos.iter().filter(|t| !remote_ids.contains(t.id())).for_each(|t| gate.note(t.id(), now_ms));
            }
        }
        let floor_note = self.ports.publish_dispatch_block(resource_floor.as_deref(), day_spend_block.as_deref(), pressure.as_deref());
        // The 120 s memory warm-up gets no thread line.
        let floor_kind = floor_now.get("kind").and_then(Value::as_str);
        let has_floor = resource_floor.as_deref().is_some_and(|r| !r.is_empty());
        let has_day = day_spend_block.is_some();
        let has_pressure = pressure.as_deref().is_some_and(|p| !p.is_empty());
        let floor_note_key = if has_floor {
            (floor_kind != Some("memory_warmup")).then(|| format!("resources:{}", floor_kind.unwrap_or("null")))
        } else if has_day {
            Some("spend".to_string())
        } else {
            has_pressure.then(|| "pressure".to_string())
        };
        let floor_sent = floor_block.as_ref().map(|block| {
            let kind = if has_floor { "resources" } else if has_day { "spend" } else { "pressure" };
            let key = hold_key(Some(kind), floor_note.as_deref(), if has_floor { floor_kind } else { None });
            (key, floor_note.clone().unwrap_or_else(|| block.clone()))
        });
        let per_task_cents = self.spend_caps().get("perTaskCents").and_then(Value::as_f64).unwrap_or(0.0);
        let no_check_reservation_at_read = !self.ports.exemption_task_ids().is_empty();
        // A card that started forgets the full cap episode.
        for task in &todos {
            if !self.untaken(task.id()) {
                self.core.cap_held_noted.borrow_mut().shift_remove(task.id());
            }
        }
        // The held record follows the memory floor only.
        let memory_floor_holds = resource_floor.is_some() && matches!(floor_kind, Some("memory" | "memory_pressure"));
        if !memory_floor_holds {
            self.core.memory_held_cards.borrow_mut().clear();
        }
        if floor_block.is_none() {
            self.core.floor_held_noted.borrow_mut().clear();
            // The cards sent with the block learn it lifted, once.
            let sent: Vec<String> = self.core.floor_block_sent.borrow().keys().cloned().collect();
            for id in sent {
                if let Some(fresh) = self.ports.get(&id, None).ok().flatten().and_then(|f| f.get("task").cloned()) {
                    self.emit(&fresh);
                }
            }
            self.core.floor_block_sent.borrow_mut().clear();
        }
        Some(TickPlan {
            settings,
            resolved,
            todos,
            remote_ids,
            effective_cap,
            per_task_cents,
            day_spend_block,
            fan_out,
            want_fan_out,
            fan_out_blocked,
            gate_runs,
            floor_now,
            resource_floor,
            pressure,
            floor_block,
            heat_holds,
            floor_note,
            floor_note_key,
            floor_sent,
            memory_floor_holds,
            heavy_busy,
            heavy_call,
            load_gate,
            now_ms,
            intruders,
            no_check_reservation_at_read,
            ramp_active,
            overflow_round: OverflowRound { no: overflow_round_no, moved: 0, by_machine: IndexMap::new() },
            why_full: None,
        })
    }

    /// «No free seat», written on the card with the numbers that say so.
    pub(crate) fn note_cap_full(self: &Rc<Self>, plan: &mut TickPlan, task: &Task, alive: Option<u32>, fan: Option<(u32, f64)>) {
        let cap = js::number(plan.effective_cap);
        let count = match alive {
            Some(alive) => format!("ci sono {alive} agent al lavoro su un tetto di {cap}"), // allow-italian: card thread text
            None => format!("il tetto di {cap} agent insieme è pieno"), // allow-italian: card thread text
        };
        let why = plan
            .why_full
            .get_or_insert_with(|| self.ports.capacity().and_then(|c| c.get("reason").and_then(Value::as_str).map(str::to_string)))
            .clone()
            .filter(|w| !w.is_empty())
            .map(|w| format!(" ({w})"))
            .unwrap_or_default();
        let held = plan.todos.iter().filter(|t| self.untaken(t.id())).count();
        let line = if held > 1 { format!(" {held} card sono ferme su questo tetto.") } else { String::new() }; // allow-italian: card thread text
        let per_fan_out = match fan {
            Some((serve, seats)) if serve > 1 => {
                let free = if seats == 1.0 { "c'è 1 posto libero".to_string() } else { format!("ci sono {} posti liberi", js::number(seats)) }; // allow-italian: card thread text
                format!(" Questa ne vuole {serve} insieme e {free}.") // allow-italian: card thread text
            }
            _ => String::new(),
        };
        self.note_cap_hold(task, &format!("In coda: {count}{why}.{per_fan_out}{line} Parte da sé appena si libera un posto. Non devi fare nulla.")); // allow-italian: card thread text
    }

    /// The delegated verdict of a card: `Ok(None)` ordinary, `Err` failed closed.
    pub(crate) fn delegated_of(self: &Rc<Self>, task: &Task) -> Result<Option<Value>, ()> {
        match self.delegated_policy(task) {
            Delegation::Owner => Ok(None),
            Delegation::Policy(policy) => Ok(Some(policy)),
            Delegation::Invalid => Err(()),
        }
    }
}

fn base36(mut n: u64) -> String {
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit((n % 36) as u32, 36).unwrap_or('0'));
        n /= 36;
        if n == 0 {
            break;
        }
    }
    digits.into_iter().rev().collect()
}

/// `resolveProject` of `server/boot/dispatcher.ts`: a worktree is never a
/// project, and an unregistered git folder is registered so it can be isolated.
pub fn resolve_board_project(host: &dyn ProjectHost, project_id: &str) -> Option<ResolvedProject> {
    let found = host.resolve_path(project_id)?;
    let owned = match host.owning_project(&found.path) {
        Some((id, path)) if found.project_store_id.as_deref() != Some(id.as_str()) => ResolvedProject { path, project_store_id: Some(id) },
        _ => found,
    };
    let mut store_id = owned.project_store_id.filter(|id| !id.is_empty());
    if store_id.is_none() && host.has_git_dir(&owned.path) {
        let registered = host.project_id_at(&owned.path).and_then(|existing| {
            if let Some(id) = existing {
                return Ok(id);
            }
            let name = owned.path.trim_end_matches('/').rsplit('/').next().unwrap_or("").to_string();
            let mut slug = host.slugify(&name);
            // The slug is unique: a same named project elsewhere gets a suffix.
            if host.slug_taken(&slug)? {
                slug = utf16_prefix(&format!("{slug}-{}", base36(host.now_ms().max(0) as u64)), 64);
            }
            let id = host.create_project(&name, &slug, &owned.path)?;
            host.log(&dispatcher_log_line(&format!("auto-registered project \"{name}\" ({}) for worktree dispatch", owned.path)), None);
            Ok(id)
        });
        match registered {
            Ok(id) => store_id = Some(id),
            Err(error) => host.log(&format!("[dispatcher] project auto-register failed for {}", owned.path), Some(&error)),
        }
    }
    Some(ResolvedProject { path: owned.path, project_store_id: store_id })
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;
    use crate::fake::{with_engine, Fake};

    #[derive(Default)]
    struct Store(RefCell<Vec<(String, String)>>);

    impl ProjectHost for Store {
        fn resolve_path(&self, id: &str) -> Option<ResolvedProject> {
            (id != "gone").then(|| ResolvedProject { path: "/code/app".into(), project_store_id: None })
        }
        fn owning_project(&self, _path: &str) -> Option<(String, String)> {
            None
        }
        fn has_git_dir(&self, _path: &str) -> bool {
            true
        }
        fn project_id_at(&self, _path: &str) -> Result<Option<String>, String> {
            Ok(None)
        }
        fn slugify(&self, name: &str) -> String {
            name.to_string()
        }
        fn slug_taken(&self, _slug: &str) -> Result<bool, String> {
            Ok(true)
        }
        fn create_project(&self, name: &str, slug: &str, _path: &str) -> Result<String, String> {
            self.0.borrow_mut().push((name.to_string(), slug.to_string()));
            Ok("new".into())
        }
        fn now_ms(&self) -> i64 {
            36
        }
        fn log(&self, _message: &str, _error: Option<&str>) {}
    }

    /// @covers KANBAN-SPENT-CARD-01
    #[test]
    fn a_dead_binding_with_no_attempt_left_is_not_failed() {
        with_engine(Fake::new(), |engine, fake| async move {
            fake.add_card("work", "p", json!({ "assignedTopicId": "gone-1", "dispatchAttempts": 2, "priorBranch": "topics/halcyon-eve" }));
            fake.add_card("empty", "p", json!({ "assignedTopicId": "gone-2", "dispatchAttempts": 2 }));
            engine.tick("p").await;
            let state = |id: &str| (fake.card(id)["status"].clone(), fake.card(id)["dispatchState"].clone());
            assert_eq!(state("work").0, "review");
            assert_eq!(state("empty"), (json!("backlog"), json!("blocked")));
        });
    }

    #[test]
    fn an_unregistered_git_folder_is_registered_under_a_free_slug() {
        let store = Store::default();
        assert_eq!(resolve_board_project(&store, "gone"), None);
        assert_eq!(resolve_board_project(&store, "p").and_then(|r| r.project_store_id).as_deref(), Some("new"));
        assert_eq!(*store.0.borrow(), vec![("app".to_string(), "app-10".to_string())]);
    }
}
