//! `task-dispatcher-queue.ts`: what the queue says and how a card leaves it.
//!
//! The manual memory start (`dispatch-memory-start.ts`) is here too: it has no
//! state but the dispatcher's and calls back into the tick.

use std::cell::RefCell;
use std::rc::Rc;

use indexmap::{IndexMap, IndexSet};
use serde_json::{json, Value};
use tokio::sync::watch;
use tokio::task::spawn_local;

use crate::api::{StartAnyway, Task};
use crate::engine::{is_node_session_key, Engine};
use crate::ports::PortResult;
use crate::ports_queue::MemoryQueueHost;
use crate::state::Set;
use crate::support::{parked_edge_event, rotate_from, CHIP_QUEUED, HEAVY_MAX_LOAD_PER_CORE, HEAVY_MAX_OWN_LOAD_PER_CORE, WAITING_MEMORY};
use crate::types::{text, Pending, TaskExt};

/// `DISPATCH_MEM_FLOOR_GB`, `DISPATCH_MEM_FLOOR_NATIVE_GB` of `dispatch-capacity.ts`.
const MEM_FLOOR_GB: f64 = 12.0;
const MEM_FLOOR_NATIVE_GB: f64 = 6.0;
/// `HEAVY_FOUND_LATE_NOTE` of `rework-notes.ts`.
const HEAVY_FOUND_LATE_NOTE: &str = "Questo task è PESANTE"; // allow-italian: the agent-facing wording is the data

#[derive(Default)]
pub struct QueueState {
    memory_start: RefCell<MemoryStart>,
}

/// `createDispatchMemoryStartController`.
#[derive(Default)]
struct MemoryStart {
    owner: Option<String>,
    admitted: IndexSet<String>,
    selected_by_project: IndexMap<String, String>,
    pending: IndexMap<String, watch::Receiver<Option<StartAnyway>>>,
}

fn started(ok: bool, code: Option<&str>) -> StartAnyway {
    StartAnyway { ok, code: code.map(str::to_string) }
}

async fn answer_of(mut receiver: watch::Receiver<Option<StartAnyway>>) -> StartAnyway {
    loop {
        if let Some(answer) = receiver.borrow_and_update().clone() {
            return answer;
        }
        if receiver.changed().await.is_err() {
            return started(false, None);
        }
    }
}

struct MemoryHost<'a>(&'a Rc<Engine>);

impl MemoryQueueHost for MemoryHost<'_> {
    fn active_task_ids(&self) -> Vec<String> {
        self.0
            .core
            .in_flight
            .borrow()
            .iter()
            .filter(|(_, slot)| slot.node.is_none() && !is_node_session_key(&slot.session_key))
            .map(|(id, _)| id.clone())
            .collect()
    }
    fn waiter_ids(&self) -> Result<Vec<String>, String> {
        self.0.ports.memory_waiter_ids().map_err(|e| e.message)
    }
    fn queue_cards(&self, ids: &[String]) -> Result<Vec<Value>, String> {
        self.0.ports.queue_cards(ids).map_err(|e| e.message)
    }
    fn can_wait(&self, card: &Value) -> bool {
        let engine = self.0;
        if card.dispatch_error() != Some(WAITING_MEMORY) || card.dispatch_state() != Some(CHIP_QUEUED) {
            return false;
        }
        let Ok(settings) = engine.ports.get_board_settings(card.project_id()) else { return false };
        engine.board_lets_start(&settings, card) && engine.task_plan_wait(card, engine.model_on_board(card, &settings).as_deref(), true, true).is_none()
    }
    fn board_order(&self, project_ids: &[String]) -> Vec<String> {
        match self.0.ports.boards_with_queued_todos() {
            Ok(boards) if !boards.is_empty() => rotate_from(&boards, self.0.core.shared.borrow().board_cursor as i64),
            _ => project_ids.to_vec(),
        }
    }
    fn cost_gb(&self, project_id: Option<&str>, dispatch_weight: Option<&str>) -> f64 {
        self.0.card_price_for(project_id, dispatch_weight)
    }
    fn start_gb(&self) -> f64 {
        let verdict = self.0.floor_verdict(false, None, None, None, false, false);
        if let Some(start) = verdict.get("startGB").and_then(Value::as_f64).filter(|n| n.is_finite()) {
            return start;
        }
        if let Some(last) = self.0.core.shared.borrow().last_memory_start_gb {
            return last;
        }
        if self.0.ports.is_cli_runtime() {
            MEM_FLOOR_GB
        } else {
            MEM_FLOOR_NATIVE_GB
        }
    }
    fn memory_reading(&self) -> Option<Value> {
        self.0.ports.memory_reading()
    }
    fn held_memory(&self) -> Option<Value> {
        self.0.ports.held_memory()
    }
    fn memory_history(&self) -> Option<Value> {
        self.0.ports.memory_history()
    }
    fn memory_consumers(&self) -> Option<Value> {
        self.0.ports.memory_consumers()
    }
    fn cards_by_ids(&self, ids: &[String]) -> Result<Vec<Value>, String> {
        self.0.ports.cards_by_ids(ids).map_err(|e| e.message)
    }
    fn broadcast_task(&self, task: Value) {
        let project = task.get("projectId").cloned().unwrap_or(Value::Null);
        self.0.ports.broadcast(json!({ "type": "task:updated", "projectId": project, "task": task }));
    }
}

impl Engine {
    /// `t.model ?? (settings.dispatchModel !== "auto" ? settings.dispatchModel : undefined)`.
    pub(crate) fn model_on_board(self: &Rc<Self>, task: &Task, settings: &Value) -> Option<String> {
        task.model()
            .map(str::to_string)
            .or_else(|| settings.get("dispatchModel").and_then(Value::as_str).filter(|m| *m != "auto").map(str::to_string))
    }

    /// The gates the tick puts before a card, as the chip and the memory queue read them.
    fn board_lets_start(self: &Rc<Self>, settings: &Value, task: &Value) -> bool {
        let flag = |key: &str| settings.get(key).and_then(Value::as_bool) == Some(true);
        if !flag("autoDispatch") || flag("dispatchPaused") || self.core.shared.borrow().draining.as_deref().is_some_and(|r| !r.is_empty()) {
            return false;
        }
        if flag("nightMode") {
            let action = self.evaluate_night(settings).decision;
            if matches!(text(&action, "action"), Some("wait" | "expire")) {
                return false;
            }
        }
        let attempts = task.get("dispatchAttempts").and_then(Value::as_f64).unwrap_or(0.0);
        if task.assigned_topic_id().is_some() || settings.get("dispatchRetryCap").and_then(Value::as_f64).is_some_and(|cap| attempts >= cap) {
            return false;
        }
        let now = topics_server_core::js::iso_time(self.clock());
        if text(task, "dispatchDeferredUntil").is_some_and(|until| until > now.as_str()) {
            return false;
        }
        self.ports.is_dispatch_blocked(task.id()).is_ok_and(|blocked| !blocked)
    }

    /// Queue a message for the turn boundary, in the order it was written.
    pub fn buffer_resume(self: &Rc<Self>, task_id: &str, message: &str, comment_ids: Option<Vec<String>>) {
        let ids = comment_ids.unwrap_or_default().into_iter().filter(|id| !id.is_empty()).collect();
        let pending = Pending { text: message.to_string(), at: self.clock(), comment_ids: ids };
        self.core.pending_resume.borrow_mut().entry(task_id.to_string()).or_default().push(pending);
    }

    pub fn queued_comment_ids(self: &Rc<Self>, queued: &[Pending]) -> Vec<String> {
        queued.iter().flat_map(|q| q.comment_ids.iter().cloned()).collect()
    }

    /// The cards a provider wall keeps in todo, and the runtimes at work.
    pub fn dispatch_work(self: &Rc<Self>) -> Value {
        let mut held = Vec::new();
        let stop = self.spend_day_stop();
        let mut spend_held: Vec<String> = Vec::new();
        let todos = self.ports.list(json!({ "scope": "all", "status": "todo", "rootsOnly": true })).unwrap_or_default();
        let mut boards: IndexMap<String, Option<Value>> = IndexMap::new();
        for task in &todos {
            let project = task.project_id().to_string();
            let settings = boards.entry(project).or_insert_with_key(|id| self.ports.get_board_settings(id).ok()).clone();
            let Some(settings) = settings else { continue };
            if !self.board_lets_start(&settings, task) {
                continue;
            }
            if stop.is_some() {
                spend_held.push(task.id().to_string());
            }
            // Quiet: a read for the chip, so it neither logs nor marks the wait.
            if let Some(wait) = self.task_plan_wait(task, self.model_on_board(task, &settings).as_deref(), true, true) {
                held.push(json!({ "taskId": task.id(), "projectId": task.project_id(), "provider": wait.provider }));
            }
        }
        let mut working: IndexMap<String, u32> = IndexMap::new();
        let in_flight: Vec<String> = self.core.in_flight.borrow().keys().cloned().collect();
        for task_id in in_flight {
            // A card that cannot be read has moved: it is no longer at work here.
            let Ok(found) = self.ports.get(&task_id, None) else { continue };
            let topic = found.as_ref().and_then(|f| f.get("task")).and_then(|t| t.assigned_topic_id()).map(str::to_string);
            let runtime = topic.and_then(|id| self.ports.topic_model_selection(&id)).and_then(|s| text(&s, "provider").map(str::to_string));
            let key = match runtime {
                Some(runtime) => self.ports.provider_hold_key(&runtime).unwrap_or(runtime),
                None => "claude".to_string(),
            };
            *working.entry(key).or_insert(0) += 1;
        }
        let spend = match stop {
            Some(Value::Object(mut stop)) if !spend_held.is_empty() => {
                stop.insert("taskIds".into(), json!(spend_held));
                Value::Object(stop)
            }
            _ => Value::Null,
        };
        json!({ "held": held, "working": working, "spend": spend })
    }

    pub fn memory_queue_snapshot(self: &Rc<Self>) -> Value {
        self.ports.memory_queue_snapshot(&MemoryHost(self))
    }

    pub fn emit(self: &Rc<Self>, task: &Task) {
        self.ports.memory_queue_emit(task, &MemoryHost(self));
    }

    pub fn notify_memory_queue(self: &Rc<Self>) {
        self.ports.memory_queue_notify(&MemoryHost(self));
    }

    pub fn memory_start_clear_admitted_when_idle(self: &Rc<Self>, task_id: &str) {
        let in_flight = self.core.in_flight.borrow().contains_key(task_id);
        let mut start = self.queue.memory_start.borrow_mut();
        if !in_flight && !start.pending.contains_key(task_id) {
            start.admitted.shift_remove(task_id);
        }
    }

    pub fn memory_start_selected_task(self: &Rc<Self>, project_id: &str) -> Option<String> {
        self.queue.memory_start.borrow().selected_by_project.get(project_id).cloned()
    }

    fn read_card(self: &Rc<Self>, task_id: &str, project_id: &str) -> Option<Task> {
        self.ports.get(task_id, Some(project_id)).ok().flatten().and_then(|f| f.get("task").cloned()).filter(|t| !t.is_null())
    }

    /// A person starts a card that waits for memory. One at a time, and two
    /// presses on the same card share one answer.
    pub async fn start_anyway(self: &Rc<Self>, project_id: &str, task_id: &str) -> StartAnyway {
        let pending = self.queue.memory_start.borrow().pending.get(task_id).cloned();
        if let Some(pending) = pending {
            return answer_of(pending).await;
        }
        let Some(task) = self.read_card(task_id, project_id) else { return started(false, Some("not_found")) };
        // Held because the computer is hot: this card alone passes, for one round.
        let queue_block = self.core.shared.borrow().floor_block_now.clone();
        if self.heat_held(queue_block.as_deref()) {
            self.core.shared.borrow_mut().heat_gate.allow(task_id);
            self.tick(project_id).await;
            self.core.shared.borrow_mut().heat_gate.revoke(task_id);
            let runs = self.read_card(task_id, project_id).is_some_and(|c| c.status() == "in_progress");
            return if runs { started(true, None) } else { started(false, Some("start_rejected")) };
        }
        let in_flight = self.core.in_flight.borrow().contains_key(task_id);
        if task.status() == "in_progress" && in_flight {
            return if self.queue.memory_start.borrow().admitted.contains(task_id) { started(true, None) } else { started(false, Some("not_memory_queued")) };
        }
        let waiter = task.status() == "todo" && task.dispatch_state() == Some(CHIP_QUEUED) && task.dispatch_error() == Some(WAITING_MEMORY);
        if !waiter {
            return started(false, Some("not_memory_queued"));
        }
        if self.is_remote_task(&task) {
            return started(false, Some("not_local_task"));
        }
        let other_owner = self.queue.memory_start.borrow().owner.as_deref().is_some_and(|owner| owner != task_id);
        if other_owner || self.local_memory_seat_taken() || self.ports.checks_running().and_then(Result::ok).unwrap_or(0) > 0 {
            return started(false, Some("memory_slot_busy"));
        }
        let (answer, receiver) = watch::channel(None);
        {
            let mut start = self.queue.memory_start.borrow_mut();
            start.owner = Some(task_id.to_string());
            start.admitted.insert(task_id.to_string());
            start.pending.insert(task_id.to_string(), receiver.clone());
        }
        let (engine, project, id) = (self.clone(), project_id.to_string(), task_id.to_string());
        spawn_local(async move {
            engine.queue.memory_start.borrow_mut().selected_by_project.insert(project.clone(), id.clone());
            engine.tick(&project).await;
            let current = engine.read_card(&id, &project);
            let running = engine.core.in_flight.borrow().contains_key(&id);
            let ok = running && current.is_some_and(|c| c.status() == "in_progress");
            {
                let mut start = engine.queue.memory_start.borrow_mut();
                if start.selected_by_project.get(&project) == Some(&id) {
                    start.selected_by_project.shift_remove(&project);
                }
                if start.owner.as_deref() == Some(id.as_str()) {
                    start.owner = None;
                }
                if !ok || !running {
                    start.admitted.shift_remove(&id);
                }
                start.pending.shift_remove(&id);
            }
            engine.notify_memory_queue();
            let _ = answer.send(Some(if ok { started(true, None) } else { started(false, Some("start_rejected")) }));
        });
        answer_of(receiver).await
    }

    /// Room for a HEAVY task now? `{ ok, load1, cores, own }`; `None` = no probe.
    pub fn heavy_load_gate(self: &Rc<Self>) -> Option<Value> {
        // Our own load first; the machine's load average is the fallback.
        let gate = |probe: Value, key: &str, per_core: f64, own: bool| {
            let load = probe.get(key).and_then(Value::as_f64)?;
            let cores = probe.get("cores").and_then(Value::as_f64)?.max(1.0);
            Some(json!({ "ok": load < cores * per_core, "load1": load, "cores": cores, "own": own }))
        };
        if let Some(own) = self.ports.own_load().and_then(|p| gate(p, "coreUnits", HEAVY_MAX_OWN_LOAD_PER_CORE, true)) {
            return Some(own);
        }
        gate(self.ports.capacity()?, "load1", HEAVY_MAX_LOAD_PER_CORE, false)
    }

    /// Why the card waits, said once per episode: the chip and one thread line.
    pub fn note_hold(self: &Rc<Self>, noted: &Set, task: &Task, why: &str, slot: Option<&str>) {
        let id = task.id();
        if self.core.in_flight.borrow().contains_key(id) || self.core.grace_timers.borrow().contains_key(id) {
            return;
        }
        if !noted.borrow_mut().insert(id.to_string()) {
            return;
        }
        // The card may have moved under our feet.
        let Ok(updated) = self.ports.set_dispatch_state(json!({ "taskId": id, "state": CHIP_QUEUED })) else { return };
        self.emit(&updated);
        // ONE slot, not a pile; `once` survives a restart for a caller's own slot.
        let mut comment = json!({ "taskId": id, "author": "system", "content": why, "kind": "service" });
        if let Some(object) = comment.as_object_mut() {
            if let Some(replaces) = slot.or_else(|| why.starts_with("In coda:").then_some("In coda:")) { // allow-italian: opening of the queue note
                object.insert("replaces".into(), replaces.into());
            }
            if slot.is_some_and(|s| !s.is_empty()) {
                object.insert("once".into(), Value::Bool(true));
            }
        }
        let _ = self.ports.add_comment(comment);
    }

    pub fn note_heavy_hold(self: &Rc<Self>, task: &Task, why: &str) {
        self.note_hold(&self.core.heavy_held_noted, task, why, None);
    }

    pub fn note_cap_hold(self: &Rc<Self>, task: &Task, why: &str) {
        self.note_hold(&self.core.cap_held_noted, task, why, None);
    }

    /// The weight just read at launch: `true` = the launch must stop, the card
    /// goes back to the queue for the claim to decide with it.
    pub fn absorb_weight(self: &Rc<Self>, task: &Task, weight: Option<&str>) -> bool {
        let read = weight.filter(|w| matches!(*w, "light" | "heavy"));
        let current = task.get("dispatchWeight").and_then(Value::as_str);
        let was_heavy = current == Some("heavy");
        // Heavy is sticky: a later light read must not erase it.
        let differs = read != current || task.get("dispatchWeight").is_none();
        if differs && !(was_heavy && read != Some("heavy")) {
            if let Err(error) = self.ports.set_dispatch_weight(json!({ "taskId": task.id(), "weight": read })) {
                self.log_error(&format!("peso non salvato per il task {}", task.id()), &error); // allow-italian: operator log line
            }
        }
        if read != Some("heavy") || was_heavy {
            return false;
        }
        self.log(&format!("task {}: pesante, scoperto al lancio \u{2192} torna in coda prima di aprire l'agente", task.id())); // allow-italian: operator log line
        let reason = format!(
            "{HEAVY_FOUND_LATE_NOTE} (compila / gira la suite / macina): lo si è scoperto leggendolo, cioè dopo che era già partito. \
Torna in coda senza consumare un tentativo e riparte da solo appena la macchina è libera. Un task così prende il turno da solo." // allow-italian: card thread text
        );
        if let Err(error) = self.release_and_emit(json!({ "taskId": task.id(), "requeue": true, "rollbackAttempt": true, "reason": reason }), true) {
            self.log_error(&format!("release of the heavy task {} failed", task.id()), &error);
        }
        true
    }

    /// The single road out of a claim. `args` is the argument of `svc.release`;
    /// `announce` is `opts.announce !== false`.
    pub fn release_and_emit(self: &Rc<Self>, args: Value, announce: bool) -> PortResult<Task> {
        let task_id = args.get("taskId").and_then(Value::as_str).unwrap_or("").to_string();
        if !self.core.in_flight.borrow().contains_key(&task_id) {
            {
                let mut shared = self.core.shared.borrow_mut();
                if shared.memory_seat_task_id.as_deref() == Some(task_id.as_str()) {
                    shared.memory_seat_task_id = None;
                }
            }
            self.memory_start_clear_admitted_when_idle(&task_id);
            self.clear_no_check_reservation(&task_id);
        }
        // Read BEFORE the release: after it the binding is gone.
        let before = self.ports.get(&task_id, None)?.and_then(|f| f.get("task").cloned());
        let bound_topic = before.as_ref().and_then(|t| t.assigned_topic_id()).map(str::to_string);
        let was_done = before.as_ref().is_some_and(|t| t.status() == "done");
        let task = self.ports.release(args.clone())?;
        self.forget_usage(&task_id);
        if let Some(topic) = bound_topic {
            if let Err(error) = self.ports.archive_topic(&topic) {
                self.log_error(&format!("archivio del topic {topic} fallito al rilascio"), &error); // allow-italian: operator log line
            }
        }
        self.emit(&task);
        if announce && !was_done {
            let requeue = args.get("requeue").and_then(Value::as_bool) == Some(true);
            if let Some(event) = parked_edge_event(&task, requeue, text(&args, "reason"), text(&args, "parkState")) {
                self.ports.broadcast(event);
            }
        }
        Ok(task)
    }

    pub fn clear_grace(self: &Rc<Self>, task_id: &str) {
        self.core.grace_timers.borrow_mut().shift_remove(task_id);
    }
}
