//! `task-dispatcher-overflow.ts`: moving a held card to another machine.
//!
//! The placement rules themselves are the capacity slice's ([`OverflowPorts`]);
//! here are the caches, the per-round clocks, the machine load and the order of
//! the writes.
//!
//! [`OverflowPorts`]: crate::ports_overflow::OverflowPorts

use std::cell::RefCell;
use std::collections::HashSet;
use std::rc::Rc;

use indexmap::{IndexMap, IndexSet};
use serde_json::{json, Value};
use topics_server_core::cloud_visual_proof::pictureless_rounds;
use tokio::task::spawn_local;
use topics_server_core::js;

use crate::api::Task;
use crate::core::{parse_iso, Delegation};
use crate::engine::Engine;
use crate::ports_overflow::{Choice, Eligibility};
use crate::state::{OverflowBranch, OverflowOrigin};
use crate::types::{text, TaskExt};

/// `OVERFLOW_MAX_PER_ROUND` and `TEXT_HOLD_OPENING` of `dispatch-overflow.ts`.
const OVERFLOW_MAX_PER_ROUND: u32 = 2;
const TEXT_HOLD_OPENING: &str = "Resta su questa macchina: il testo cita"; // allow-italian: text a person reads
/// `STEAL_AFTER_MS`, `STEAL_SKIP_MS` of `dispatch-fleet-plan.ts`.
const STEAL_AFTER_MS: i64 = 10 * 60_000;
const STEAL_SKIP_MS: i64 = 30 * 60_000;
/// `BRANCH_NOWHERE_REASON` of `branch-on-origin.ts`.
const BRANCH_NOWHERE_REASON: &str = "il ramo non c'è né qui né su origin"; // allow-italian: compared by value
/// `CLOUD_HOLD_KEY` of `lib/cloud-weekly-limit.ts`.
const CLOUD_HOLD_KEY: &str = "claude-cloud";

#[derive(Default)]
pub struct OverflowState {
    phantom_branches: RefCell<IndexMap<String, IndexSet<String>>>,
    bound_noted: RefCell<IndexSet<String>>,
    refusal_logged: RefCell<IndexMap<String, String>>,
    text_hold_noted: RefCell<IndexSet<String>>,
    verdict_asked: RefCell<IndexSet<String>>,
}

/// The overflow moves of one board round.
#[derive(Debug, Clone, Default)]
pub struct OverflowRound {
    pub no: u64,
    pub moved: u32,
    pub by_machine: indexmap::IndexMap<String, u32>,
}

fn str_of<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn yes(value: &Value, key: &str) -> bool {
    value.get(key).and_then(Value::as_bool) == Some(true)
}

fn string_list(value: &Value, key: &str) -> Vec<String> {
    value.get(key).and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

/// The card with `description ?? descriptionPreview`, as every rule reads it.
fn described(task: &Task) -> Value {
    let mut card = task.clone();
    let description = task.get("description").filter(|d| !d.is_null()).or_else(|| task.get("descriptionPreview")).cloned();
    if let (Some(object), Some(description)) = (card.as_object_mut(), description) {
        object.insert("description".into(), description);
    }
    card
}

/// The model the run would use: the card's, else the board's (`auto` = no choice).
fn wanted_model(task: &Task, dispatch_model: Option<&str>) -> Option<String> {
    task.model().map(str::to_string).or_else(|| dispatch_model.filter(|m| !m.is_empty() && *m != "auto").map(str::to_string))
}

fn node_bound(task: &Task) -> bool {
    text(task, "claudeTaskId").is_some_and(|id| id.starts_with("node-run:"))
}

impl Engine {
    fn machines(self: &Rc<Self>) -> Option<Result<Vec<Value>, crate::ports::PortError>> {
        self.ports.overflow_machines()
    }

    fn sent_machines(self: &Rc<Self>) -> Option<Result<Vec<Value>, crate::ports::PortError>> {
        self.machines().map(|list| list.map(|list| list.iter().map(|m| self.ports.with_sent(m)).collect()))
    }

    fn local_id(self: &Rc<Self>) -> Option<String> {
        self.ports.node_ports()?.local_machine_id()
    }

    fn slots_of(self: &Rc<Self>, machine: &Value, running: f64, card_mb: Option<f64>) -> f64 {
        self.ports.machine_slots(machine, running, self.clock(), card_mb)
    }

    fn has_room(self: &Rc<Self>, machine: &Value, card_mb: Option<f64>) -> bool {
        let id = str_of(machine, "id");
        let load = self.machine_load(id);
        load < self.slots_of(machine, load, card_mb)
    }

    fn not_owner_card(self: &Rc<Self>, task: &Task) -> bool {
        self.delegated_policy(task) != Delegation::Owner
    }

    /// Whether the cloud may be chosen and whether it goes first: `(credit, first)`.
    fn cloud_verdict(self: &Rc<Self>) -> (bool, bool) {
        let hold = self.ports.cloud_credit().unwrap_or_else(|| {
            let now = self.clock();
            self.ports.provider_hold(now, None).is_none() && self.ports.provider_hold(now, Some(CLOUD_HOLD_KEY)).is_none()
        });
        let quota = self.ports.cloud_quota();
        let quota = quota.as_ref().and_then(Value::as_str).unwrap_or("unknown");
        (hold && quota != "over", hold && quota == "ok")
    }

    fn paced(self: &Rc<Self>, task: &Task) -> bool {
        self.ports.cloud_paced(task).unwrap_or(false)
    }

    fn wake_failed_asleep(self: &Rc<Self>, machine: &Value) -> bool {
        str_of(machine, "kind") == "node" && self.ports.wake_has_failed(str_of(machine, "id"))
    }

    fn blocked_for(self: &Rc<Self>, machine_id: &str, project_id: &str) -> bool {
        self.ports.node_blocked(machine_id) || self.ports.publish_blocked(machine_id, project_id, self.clock())
    }

    /// The card's pinned machine declares 0 slots: it takes no new card.
    pub fn pinned_machine_drained(self: &Rc<Self>, task: &Task) -> bool {
        let Some(pinned) = text(task, "machineId") else { return false };
        matches!(self.machines(), Some(Ok(list)) if list.iter().any(|m| str_of(m, "id") == pinned && m.get("slots").and_then(Value::as_f64) == Some(0.0)))
    }

    /// The pinned machine already runs as many cards as it has seats.
    pub fn pinned_machine_full(self: &Rc<Self>, task: &Task) -> bool {
        let Some(pinned) = text(task, "machineId") else { return false };
        let Some(Ok(list)) = self.machines() else { return false };
        let Some(machine) = list.iter().find(|m| str_of(m, "id") == pinned && m.get("slots").is_some()) else { return false };
        let Ok(running) = self.ports.count_running_on_machine(pinned, Some(task.id())) else { return false };
        let running = f64::from(running);
        running >= self.slots_of(&self.ports.with_sent(machine), running, None)
    }

    /// A todo card pinned to a machine that cannot run it moves to an allowed
    /// one, or back here. `true` = the card moved.
    pub fn reassign_from_forbidden(self: &Rc<Self>, task: &Task, dispatch_model: Option<&str>) -> bool {
        let Some(pinned_id) = text(task, "machineId").map(str::to_string) else { return false };
        if self.ports.overflow_machines().is_none() || self.not_owner_card(task) || node_bound(task) {
            return false;
        }
        let machines = match self.machines() {
            Some(Ok(list)) => list,
            Some(Err(error)) => {
                self.log_error("reassign: machine list failed", &error);
                return false;
            }
            None => return false,
        };
        let Some(pinned) = machines.iter().find(|m| str_of(m, "id") == pinned_id).cloned() else { return false };
        let model = wanted_model(task, dispatch_model);
        let now = self.clock();
        let project = task.project_id().to_string();
        // A machine that returned a card of this project without its branch cannot publish for it.
        let blocked = |id: &str| self.blocked_for(id, &project);
        let mute = self.ports.machine_mute(&pinned, now);
        let card = described(task);
        let requires = self.ports.effective_requires(&card);
        // A cloud card sent back for its pictures gets one more round there, to read why.
        let needs = if str_of(&pinned, "kind") == "cloud" && self.owes_picture_round(task.id()) {
            self.ports.requires_without_pictures(&card)
        } else {
            requires.clone()
        };
        let lacks_requires = !self.ports.machine_fits_requires(&pinned, needs.as_deref());
        let forbidden = self.ports.machine_forbidden(&pinned, &blocked);
        let lacks_model = self.ports.machine_lacks_model(&pinned, model.as_deref());
        if !(forbidden || lacks_model || lacks_requires || mute) {
            return false;
        }
        let name = str_of(&pinned, "name").to_string();
        // A mute machine keeps the cards that are bound to it, and the thread says why once.
        if mute && !forbidden && !lacks_model && !lacks_requires {
            let others: Vec<Value> = machines.iter().filter(|m| str_of(m, "id") != pinned_id).cloned().collect();
            if let Some(bound) = self.ports.pin_bound_reason(&card, &pinned, &others) {
                if self.overflow.bound_noted.borrow_mut().insert(task.id().to_string()) {
                    let note = self.ports.pin_bound_note(&name, &bound);
                    if let Err(error) = self.ports.add_comment(json!({ "taskId": task.id(), "author": "system", "kind": "service", "content": note })) {
                        self.log_error(&format!("reassign: note on {} failed", task.id()), &error);
                    }
                }
                return false;
            }
        }
        let (cloud_credit, cloud_first) = self.cloud_verdict();
        let (_, github) = self.overflow_origin_of(&project);
        // A sleeping node whose last wake failed is no target here either.
        let candidates: Vec<Value> = machines.iter().filter(|m| str_of(m, "id") == pinned_id || !self.wake_failed_asleep(m)).cloned().collect();
        let load = |id: &str| self.machine_load(id);
        let choice = Choice {
            cloud_credit,
            cloud_paced: self.paced(task),
            cloud_first,
            github_origin: github && self.cloud_refusal(task).is_none(),
            model: model.as_deref(),
            card_mb: None,
            requires,
            load: &load,
            wake_blocked: &blocked,
        };
        let target = self.ports.pick_reassign_target(&candidates, &pinned_id, &choice);
        let target_id = target.as_ref().map(|m| str_of(m, "id").to_string());
        let target_name = target.as_ref().map(|m| str_of(m, "name").to_string());
        let moved = self.ports.update(json!({ "taskId": task.id(), "actor": "agent", "by": "dispatcher", "patch": { "machineId": target_id } }));
        let written = moved.and_then(|moved| {
            self.emit(&moved);
            let silent = (mute && !self.ports.machine_forbidden(&pinned, &blocked)).then(|| {
                let beat = pinned.get("lastHeartbeatMs").and_then(Value::as_f64).unwrap_or(now as f64);
                ((now as f64 - beat) / 60_000.0 + 0.5).floor() as i64
            });
            let note = self.ports.reassign_note(&name, target_name.as_deref(), silent);
            self.ports.add_comment(json!({ "taskId": task.id(), "author": "system", "kind": "service", "content": note }))
        });
        if let Err(error) = written {
            self.log_error(&format!("reassign: move of {} failed", task.id()), &error);
            return false;
        }
        self.log(&format!("reassign: {} left {name}, now {}", task.id(), target_name.as_deref().unwrap_or("local")));
        true
    }

    /// Whether the cloud refuses this repository with every account that may launch.
    fn cloud_refusal(self: &Rc<Self>, task: &Task) -> Option<Value> {
        let refusal = self.ports.cloud_refuses_project(task.project_id()).filter(|r| r.get("accounts").and_then(Value::as_array).is_some_and(|a| !a.is_empty()));
        let Some(refusal) = refusal else {
            self.overflow.refusal_logged.borrow_mut().shift_remove(task.id());
            return None;
        };
        let said = refusal
            .get("accounts")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|a| format!("{} until {}", a.get("account").and_then(Value::as_str).unwrap_or("?"), js::iso_time(a.get("untilMs").and_then(Value::as_f64).unwrap_or(0.0) as i64)))
            .collect::<Vec<_>>()
            .join(", ");
        let old = self.overflow.refusal_logged.borrow().get(task.id()).cloned();
        if old.as_deref() != Some(said.as_str()) {
            self.log(&format!("overflow: cloud skipped for {}: GitHub app refuses {} for every account ({said})", task.id(), str_of(&refusal, "repo")));
            self.overflow.refusal_logged.borrow_mut().insert(task.id().to_string(), said);
        }
        Some(refusal)
    }

    /// The chip's brake: the repository and when the first refusal expires.
    fn refusal_hold(refusal: Option<&Value>) -> Option<Value> {
        let refusal = refusal?;
        let until = refusal.get("accounts").and_then(Value::as_array)?.iter().filter_map(|a| a.get("untilMs").and_then(Value::as_f64)).fold(f64::INFINITY, f64::min);
        Some(json!({ "repo": refusal.get("repo"), "until": js::iso_time(until as i64) }))
    }

    /// Runs on another, reachable machine: this Mac spends nothing on it.
    pub fn is_remote_task(self: &Rc<Self>, task: &Task) -> bool {
        let Some(machine) = text(task, "machineId") else { return false };
        // «This Mac only» beats a leftover machine from an earlier node run.
        if yes(task, "stayLocal") && task.status() == "todo" {
            return false;
        }
        // A registry agent's workspace exists only on this machine.
        if text(task, "agentId").is_some() {
            return false;
        }
        let Some(node) = self.ports.node_ports() else { return false };
        let address = node.base_url_of(machine).is_some_and(|a| !a.is_empty());
        node.local_machine_id().is_some_and(|local| local != machine) && address
    }

    pub fn begin_overflow_round(self: &Rc<Self>, project_id: &str) -> u64 {
        let mut rounds = self.core.overflow_rounds.borrow_mut();
        let round = rounds.entry(project_id.to_string()).or_insert(0);
        *round += 1;
        *round
    }

    /// `(ok, github)` from the cache; a stale entry starts a new lookup.
    fn overflow_origin_of(self: &Rc<Self>, project_id: &str) -> (bool, bool) {
        let known = self.core.overflow_origin.borrow().get(project_id).cloned();
        if let Some(known) = &known {
            if self.clock() - known.at < 10 * 60_000 {
                return (known.ok, known.github);
            }
        }
        if let Some(node) = self.ports.node_ports() {
            if self.core.overflow_origin_pending.borrow_mut().insert(project_id.to_string()) {
                let (engine, project) = (self.clone(), project_id.to_string());
                spawn_local(async move {
                    let (ok, github) = match node.origin_url_of(&project).await {
                        Ok(origin) => {
                            let ok = origin.is_some_and(|o| !o.is_empty());
                            let github = match engine.ports.github_origin_of(&project).filter(|_| ok) {
                                Some(asked) => asked.await.unwrap_or(false),
                                None => false,
                            };
                            (ok, github)
                        }
                        Err(_) => (false, false),
                    };
                    let at = engine.clock();
                    engine.core.overflow_origin.borrow_mut().insert(project.clone(), OverflowOrigin { ok, github, at });
                    engine.core.overflow_origin_pending.borrow_mut().shift_remove(&project);
                });
            }
        }
        known.map_or((false, false), |k| (k.ok, k.github))
    }

    /// `true` only before this project's origin has ever answered.
    pub fn overflow_origin_unresolved(self: &Rc<Self>, project_id: &str) -> bool {
        // Called for its side effect too: it starts the lookup.
        self.overflow_origin_of(project_id);
        !self.core.overflow_origin.borrow().contains_key(project_id)
    }

    pub fn any_overflow_seat_elsewhere(self: &Rc<Self>, local_id: Option<&str>, skip_machine_ids: Option<&[String]>) -> bool {
        let Some(Ok(machines)) = self.sent_machines() else { return false };
        machines.iter().any(|m| {
            let id = str_of(m, "id");
            Some(id) != local_id && !skip_machine_ids.is_some_and(|s| s.iter().any(|x| x == id)) && yes(m, "online") && self.has_room(m, None)
        })
    }

    fn phantom_of(self: &Rc<Self>, task_id: &str) -> Vec<String> {
        self.overflow.phantom_branches.borrow().get(task_id).map(|s| s.iter().cloned().collect()).unwrap_or_default()
    }

    /// `None` = the push is under way.
    fn overflow_branch_ready(self: &Rc<Self>, task: &Task) -> Option<bool> {
        let id = task.id().to_string();
        let Some(branch) = self.ports.carried_branch(task, &self.phantom_of(&id)).filter(|b| !b.is_empty()) else { return Some(true) };
        // No way to push: the card cannot carry its branch, so it does not leave.
        let Some(node) = self.ports.node_ports() else { return Some(false) };
        if let Some(known) = self.core.overflow_branch.borrow().get(&id) {
            if known.branch == branch && self.clock() - known.at < 60_000 {
                return Some(known.ok);
            }
        }
        if self.core.overflow_branch_pending.borrow().contains(&id) {
            return None;
        }
        let Some(push) = node.ensure_branch_on_origin(task.project_id(), &branch) else { return Some(false) };
        self.core.overflow_branch_pending.borrow_mut().insert(id.clone());
        let engine = self.clone();
        spawn_local(async move {
            let answer = push.await;
            let at = engine.clock();
            let (ok, reason) = match &answer {
                Ok(r) => (yes(r, "ok"), str_of(r, "reason").to_string()),
                Err(error) => (false, format!("Error: {}", error.message)),
            };
            if answer.is_ok() && !ok && reason == BRANCH_NOWHERE_REASON {
                engine.overflow.phantom_branches.borrow_mut().entry(id.clone()).or_default().insert(branch.clone());
                engine.core.overflow_branch.borrow_mut().shift_remove(&id);
                engine.log(&format!("overflow: {id} names {branch}, which exists nowhere: falling back to the next branch it carries"));
            } else {
                if answer.is_ok() && !ok {
                    engine.log(&format!("overflow: {id} stays, its branch {branch} cannot reach origin: {reason}"));
                }
                let reason = if ok { String::new() } else { reason };
                engine.core.overflow_branch.borrow_mut().insert(id.clone(), OverflowBranch { branch, ok, reason, at });
            }
            engine.core.overflow_branch_pending.borrow_mut().shift_remove(&id);
        });
        None
    }

    /// Every live card that names the machine, or its live runs, whichever is more.
    pub fn machine_load(self: &Rc<Self>, machine_id: &str) -> f64 {
        let counted = self.ports.count_on_machine(machine_id);
        let resting = self.ports.resting_on_machine(machine_id);
        let (n, resting) = match (counted, resting) {
            (Ok(n), Ok(resting)) => (f64::from(n), resting.into_iter().collect::<HashSet<_>>()),
            _ => (f64::INFINITY, HashSet::new()),
        };
        let prefix = format!("node:{machine_id}:");
        let live = self
            .core
            .in_flight
            .borrow()
            .iter()
            .filter(|(id, slot)| {
                !resting.contains(*id)
                    && (slot.node.as_ref().is_some_and(|node| str_of(node, "machineId") == machine_id) || slot.session_key.starts_with(&prefix))
            })
            .count();
        n.max(live as f64)
    }

    /// `effectiveSlots(machine, load)` of `dispatch-overflow.ts`.
    pub fn effective_slots(self: &Rc<Self>, machine: &Value, load: f64) -> Value {
        let slots = self.slots_of(machine, load, None);
        if slots.fract() == 0.0 {
            json!(slots as i64)
        } else {
            json!(slots)
        }
    }

    pub fn mark_memory_held(self: &Rc<Self>, task: &Task, round: u64) {
        let held = crate::state::MemoryHeld { project_id: task.project_id().to_string(), round };
        self.core.memory_held_cards.borrow_mut().insert(task.id().to_string(), held);
    }

    /// A card that leaves todo, or comes back to it, is no longer a held one.
    pub fn forget_overflow_clock(self: &Rc<Self>, task_id: &str) {
        self.core.memory_held_cards.borrow_mut().shift_remove(task_id);
        self.core.overflow_branch.borrow_mut().shift_remove(task_id);
        self.overflow.phantom_branches.borrow_mut().shift_remove(task_id);
    }

    /// Boards that will not tick this pass hold nothing by memory.
    pub fn prune_overflow_clocks_outside(self: &Rc<Self>, ticking: &HashSet<String>) {
        let gone: Vec<String> = self.core.memory_held_cards.borrow().iter().filter(|(_, e)| !ticking.contains(&e.project_id)).map(|(id, _)| id.clone()).collect();
        for id in gone {
            self.forget_overflow_clock(&id);
        }
    }

    /// End of a round: a card this round did not mark held loses its record. A held
    /// resume is never marked by a round, and keeps what origin said of its branch:
    /// asked again at every tick, that is one `git ls-remote` per card each time.
    pub fn prune_overflow_clocks(self: &Rc<Self>, project_id: &str, round: u64) {
        self.core.memory_held_cards.borrow_mut().retain(|_, e| !(e.project_id == project_id && e.round != round));
        let held = self.core.memory_held_cards.borrow();
        self.core.overflow_branch.borrow_mut().retain(|id, _| held.contains_key(id) || self.resume_is_held(id));
    }

    /// Wakes a sleeping node, never assigns to it.
    fn probe_sleeping_node(self: &Rc<Self>, task: &Task, machines: &[Value], model: Option<&str>) {
        let load = |id: &str| self.machine_load(id);
        let due = |id: &str| self.ports.wake_probe_due(id);
        let Some(machine) = self.ports.pick_node_to_wake(machines, model, &load, &due) else { return };
        let Some(node) = self.ports.node_ports() else { return };
        let (id, name) = (str_of(&machine, "id").to_string(), str_of(&machine, "name").to_string());
        self.ports.wake_probe_begin(&id);
        let base_url = node.base_url_of(&id).unwrap_or_default();
        self.log(&format!("overflow: wake probe for {name}, no card moves there until it beats"));
        let payload = json!({
            "hook_event_name": "node-run",
            "session_id": format!("wake-probe:{id}"),
            "cwd": node.project_path_of(task.project_id()).unwrap_or_default(),
            "task_id": "",
            "project_id": task.project_id(),
            "machine_id": id,
            "machine_name": name,
            "node_base_url": base_url,
            "origin_url": "",
            "git_author_name": "",
            "git_author_email": "",
        });
        let run = node.run_node_hook(&id, &payload);
        let engine = self.clone();
        spawn_local(async move {
            match run.await {
                Ok(result) if !yes(&result, "ok") => engine.ports.wake_failed(&id),
                Ok(_) => {}
                Err(error) => engine.log_error(&format!("overflow: wake probe for {name} failed to start"), &error),
            }
        });
    }

    fn note_node_waking(self: &Rc<Self>, task: &Task, machines: &[Value]) {
        let waking = machines
            .iter()
            .filter(|m| str_of(m, "kind") == "node" && !yes(m, "online") && yes(m, "wakeable"))
            .find_map(|m| self.ports.wake_probe_next_at(str_of(m, "id")).map(|at| json!({ "node": str_of(m, "name"), "nextAt": js::iso_time(at) })));
        self.ports.set_node_waking(task.id(), waking);
    }

    /// The card's predicted memory in MB (MACHINE-70).
    fn predicted_mb_of(self: &Rc<Self>, task: &Task, dispatch_model: Option<&str>) -> f64 {
        let peak = self.ports.card_observed_peak_gb(task.id());
        let native = self.native_engine(task, wanted_model(task, dispatch_model).as_deref());
        let kind = if text(task, "dispatchWeight") == Some("heavy") {
            "heavy"
        } else if native {
            "native"
        } else {
            "cli"
        };
        self.ports.predict_card_mb(kind, peak.map(|gb| gb * 1024.0))
    }

    /// A machine outside `skip` has a seat this card could use (MACHINE-72).
    pub fn seat_for_card(self: &Rc<Self>, task: &Task, settings: &Value, skip: &[String]) -> bool {
        if self.ports.overflow_machines().is_none() {
            return false;
        }
        let local = self.local_id();
        let card = described(task);
        let (root, home) = self.repo_of(task);
        let cloud_only = self.ports.needs_mac_bridge(&card, root.as_deref(), &home);
        let dispatch_model = text(settings, "dispatchModel");
        let model = wanted_model(task, dispatch_model);
        let card_mb = self.predicted_mb_of(task, dispatch_model);
        let Some(Ok(machines)) = self.sent_machines() else { return false };
        let bridged = cloud_only && self.bridge_covers(task, &card);
        machines.iter().any(|m| {
            let id = str_of(m, "id");
            Some(id) != local.as_deref()
                && !skip.iter().any(|s| s == id)
                && yes(m, "online")
                && (!cloud_only || str_of(m, "kind") == "cloud")
                && self.fits_card(m, &card, bridged)
                && !self.ports.machine_lacks_model(m, model.as_deref())
                && self.has_room(m, Some(card_mb))
        })
    }

    /// Some online machine outside `skip` satisfies `requires`, load ignored.
    pub fn machine_fits_elsewhere(self: &Rc<Self>, task: &Task, skip: &[String]) -> bool {
        // No list, or it fails: unknown, answered "yes".
        let Some(Ok(machines)) = self.machines() else { return true };
        let requires = self.ports.effective_requires(&described(task)).unwrap_or_default();
        let skipped = |id: &str| skip.iter().any(|s| s == id);
        if machines.iter().any(|m| !skipped(str_of(m, "id")) && yes(m, "online") && self.ports.machine_fits_requires(m, Some(&requires))) {
            return true;
        }
        // The local machine counts too, listed or not.
        if !self.local_id().is_some_and(|l| !l.is_empty() && !skipped(&l)) {
            return false;
        }
        match self.ports.local_capabilities() {
            Some(capabilities) => self.ports.missing_capabilities(&capabilities, &requires).is_empty(),
            None => requires.is_empty(),
        }
    }

    /// Work stealing: a placed card whose machine has no room leaves it (MACHINE-72).
    pub fn steal_queued(self: &Rc<Self>, task: &Task, settings: &Value, round: &mut OverflowRound) -> bool {
        let (Some(from), Some(placed_at)) = (text(task, "machineId").map(str::to_string), text(task, "overflowedAt")) else { return false };
        if task.status() != "todo" || self.ports.overflow_machines().is_none() || self.ports.node_ports().is_none() {
            return false;
        }
        if self.not_owner_card(task) || node_bound(task) {
            return false;
        }
        if parse_iso(placed_at).is_some_and(|at| self.clock() - at < STEAL_AFTER_MS) {
            return false;
        }
        let Some(Ok(machines)) = self.machines() else { return false };
        let Some(pinned) = machines.iter().find(|m| str_of(m, "id") == from) else { return false };
        let paced = str_of(pinned, "kind") == "cloud" && self.paced(task);
        if !paced && !self.pinned_machine_full(task) {
            return false;
        }
        let mut skip: IndexSet<String> = string_list(task, "overflowSkipMachines").into_iter().collect();
        skip.insert(from);
        let skip: Vec<String> = skip.into_iter().collect();
        if !self.seat_for_card(task, settings, &skip) {
            return false;
        }
        let until = js::iso_time(self.clock() + STEAL_SKIP_MS);
        let freed = match self.ports.update(json!({ "taskId": task.id(), "actor": "agent", "by": "dispatcher", "patch": { "machineId": null, "overflowSkip": { "machineId": skip.join(","), "until": until } } })) {
            Ok(freed) => freed,
            Err(error) => {
                self.log_error(&format!("steal: unpin of {} failed", task.id()), &error);
                return false;
            }
        };
        let why = if paced { "held by the cloud pace" } else { "no room there" };
        self.log(&format!("steal: {} left {}, {why}", task.id(), str_of(pinned, "name")));
        if !self.overflow_card_to_free_seat(&freed, settings, round, None) {
            self.emit(&freed);
        }
        true
    }

    fn eligible(self: &Rc<Self>, card: &Value, settings: &Value, local_id: Option<&str>, repo: &(Option<String>, String), bridge: Option<&Value>) -> bool {
        let covers = bridge.map(|bridge| {
            let roots = string_list(bridge, "roots");
            move |card: &Value| self.ports.mac_bridge_covers(card, &roots).unwrap_or(false)
        });
        let covers: Option<&dyn Fn(&Value) -> bool> = match &covers {
            Some(covers) => Some(covers),
            None => None,
        };
        self.ports.overflow_eligible(&Eligibility { card, settings, local_id, root: repo.0.as_deref(), home: &repo.1, bridge: covers })
    }

    /// `overflowEligible` as the tick and the claim ask it, over the card as they pass it.
    pub(crate) fn may_leave_this_machine(self: &Rc<Self>, task: &Task, settings: &Value, local_id: Option<&str>, with_bridge: bool) -> bool {
        let mut card = described(task);
        let delegated = self.not_owner_card(task);
        if let Some(object) = card.as_object_mut() {
            object.insert("delegated".into(), Value::Bool(delegated));
        }
        let bridge = if with_bridge { self.mac_bridge_for(task) } else { None };
        self.eligible(&card, settings, local_id, &self.repo_of(task), bridge.as_ref())
    }

    /// One local card takes a free seat elsewhere. `true` = it now runs there.
    pub fn overflow_card_to_free_seat(self: &Rc<Self>, task: &Task, settings: &Value, round: &mut OverflowRound, live_branch: Option<&str>) -> bool {
        self.seat_elsewhere(task, settings, round, live_branch, true)
    }

    /// The same search; without `take` it stops at the seat it found and moves nothing.
    pub(crate) fn seat_elsewhere(self: &Rc<Self>, task: &Task, settings: &Value, round: &mut OverflowRound, live_branch: Option<&str>, take: bool) -> bool {
        if self.ports.overflow_machines().is_none() || self.ports.node_ports().is_none() {
            return false;
        }
        // A resume moves only from a pushed branch: its worktree is not carried.
        let is_resume = task.status() == "in_progress";
        let live = if is_resume { live_branch.map(crate::support::js_trim).filter(|b| !b.is_empty()).map(str::to_string) } else { None };
        let carried = live.clone().or_else(|| self.ports.carried_branch(task, &self.phantom_of(task.id()))).filter(|b| !b.is_empty());
        if is_resume && carried.is_none() {
            return false;
        }
        let mut owned = task.clone();
        if let (Some(live), Some(object)) = (&live, owned.as_object_mut()) {
            object.insert("deliveryBranch".into(), Value::Null);
            object.insert("priorBranch".into(), live.clone().into());
        }
        let task = &owned;
        let local = self.local_id().filter(|l| !l.is_empty());
        // A delegated card's authority names THIS machine.
        let delegated = self.not_owner_card(task);
        let mut card = described(task);
        if let Some(object) = card.as_object_mut() {
            object.insert("delegated".into(), Value::Bool(delegated));
        }
        let repo = self.repo_of(task);
        let bridge = self.mac_bridge_for(task);
        let Some(local) = local.filter(|l| self.eligible(&card, settings, Some(l), &repo, bridge.as_ref())) else {
            self.core.memory_held_cards.borrow_mut().shift_remove(task.id());
            if let Some(local) = self.local_id().filter(|l| !l.is_empty()) {
                self.note_text_hold(task, &card, settings, &local, &repo);
            }
            return false;
        };
        // Asked from the first round that sees the card, so the answer is in by the time it matters.
        let project = task.project_id().to_string();
        let (origin_ok, github) = self.overflow_origin_of(&project);
        if !origin_ok {
            return false;
        }
        // Its own branch reaches origin first.
        if self.overflow_branch_ready(task) != Some(true) {
            return false;
        }
        // A card that leaves only through the Mac bridge goes only to the cloud.
        let cloud_only = self.ports.needs_mac_bridge(&card, repo.0.as_deref(), &repo.1);
        let listed = match self.sent_machines() {
            Some(Ok(list)) => list,
            Some(Err(error)) => {
                self.log_error("overflow: machine list failed", &error);
                return false;
            }
            None => return false,
        };
        let skip = string_list(task, "overflowSkipMachines");
        let machines: Vec<Value> = listed
            .into_iter()
            .filter(|m| {
                let id = str_of(m, "id");
                id != local
                    && (!cloud_only || str_of(m, "kind") == "cloud")
                    && !skip.iter().any(|s| s == id)
                    && self.fits_card(m, &card, cloud_only)
                    && round.by_machine.get(id).copied().unwrap_or(0) < OVERFLOW_MAX_PER_ROUND
            })
            .collect();
        let (cloud_credit, cloud_first) = self.cloud_verdict();
        let dispatch_model = text(settings, "dispatchModel");
        let model = wanted_model(task, dispatch_model);
        // The first beat after a wake restarts the probe series.
        for machine in machines.iter().filter(|m| str_of(m, "kind") == "node") {
            self.ports.wake_probe_settle(str_of(machine, "id"));
        }
        let refused = if github && machines.iter().any(|m| str_of(m, "kind") == "cloud") { self.cloud_refusal(task) } else { None };
        let candidates: Vec<Value> = machines.iter().filter(|m| !self.wake_failed_asleep(m)).cloned().collect();
        let card_mb = self.predicted_mb_of(task, dispatch_model);
        let load = |id: &str| self.machine_load(id);
        let blocked = |id: &str| self.blocked_for(id, &project);
        let choice = Choice {
            cloud_credit,
            cloud_paced: self.paced(task),
            cloud_first,
            github_origin: github && refused.is_none(),
            model: model.as_deref(),
            card_mb: Some(card_mb),
            requires: None,
            load: &load,
            wake_blocked: &blocked,
        };
        let Some(target) = self.ports.pick_overflow_machine(&candidates, &choice) else {
            let pace = if self.paced(task) { self.ports.cloud_pace_reason(task) } else { None };
            self.ports.set_cloud_pace_hold(task.id(), pace);
            self.ports.set_cloud_refusal_hold(task.id(), Self::refusal_hold(refused.as_ref()));
            self.probe_sleeping_node(task, &machines, model.as_deref());
            self.note_node_waking(task, &machines);
            return false;
        };
        if !take {
            return true;
        }
        self.ports.set_node_waking(task.id(), None);
        self.ports.set_cloud_pace_hold(task.id(), None);
        self.ports.set_cloud_refusal_hold(task.id(), None);
        let target_id = str_of(&target, "id").to_string();
        // A resume leaves in ONE write: a refusal leaves it in progress, on its topic.
        let mut args = json!({ "taskId": task.id(), "machineId": target_id, "localMachineId": local });
        if let (true, Some(object)) = (is_resume, args.as_object_mut()) {
            object.insert("resume".into(), json!({ "priorBranch": carried }));
        }
        let moved = match self.ports.overflow_to_machine(args) {
            Ok(Some(moved)) => moved,
            Ok(None) => return false,
            Err(error) => {
                self.log_error(&format!("overflow: move of {} failed", task.id()), &error);
                return false;
            }
        };
        round.moved += 1;
        *round.by_machine.entry(target_id).or_insert(0) += 1;
        self.core.memory_held_cards.borrow_mut().shift_remove(task.id());
        self.core.overflow_branch.borrow_mut().shift_remove(task.id());
        self.core.floor_block_sent.borrow_mut().shift_remove(task.id());
        self.ports.note_sent(&target);
        let name = str_of(&target, "name").to_string();
        self.log(&format!("overflow: {} moved to {name} ({}), a free seat there", task.id(), str_of(&target, "kind")));
        self.emit(&moved);
        let note = self.ports.overflow_note(&name);
        // The move stands without its line.
        let _ = self.ports.add_comment(json!({ "taskId": task.id(), "author": "system", "kind": "service", "content": note }));
        true
    }

    /// The line a person reads when the text rule keeps an undeclared card here.
    fn note_text_hold(self: &Rc<Self>, task: &Task, card: &Value, settings: &Value, local_id: &str, repo: &(Option<String>, String)) {
        if self.overflow.text_hold_noted.borrow().contains(task.id()) || task.get("requires").is_some_and(Value::is_array) {
            return;
        }
        let mut free = card.clone();
        if let Some(object) = free.as_object_mut() {
            object.insert("requires".into(), json!([]));
        }
        if !self.eligible(&free, settings, Some(local_id), repo, None) {
            return;
        }
        // The bridge carries this card to the cloud: no «stays here» line.
        if self.eligible(card, settings, Some(local_id), repo, self.mac_bridge_for(task).as_ref()) {
            return;
        }
        let Some(matched) = self.ports.mac_only_match(card, repo.0.as_deref(), &repo.1).filter(|m| !m.is_empty()) else { return };
        if !matches!(self.machines(), Some(Ok(list)) if list.iter().any(|m| str_of(m, "id") != local_id)) {
            return;
        }
        // The classifier decides first; the text rule when it does not answer.
        if self.overflow.verdict_asked.borrow().contains(task.id()) {
            return;
        }
        let description = card.get("description").and_then(Value::as_str);
        match self.ports.classify_local_files(str_of(task, "text"), description) {
            Some(asked) => {
                self.overflow.verdict_asked.borrow_mut().insert(task.id().to_string());
                let (engine, id) = (self.clone(), task.id().to_string());
                spawn_local(async move {
                    let verdict = asked.await.ok().flatten();
                    engine.settle_local_files_verdict(&id, verdict, &matched);
                });
            }
            None => self.write_text_hold_note(task.id(), &matched),
        }
    }

    fn write_text_hold_note(self: &Rc<Self>, task_id: &str, matched: &str) {
        self.overflow.text_hold_noted.borrow_mut().insert(task_id.to_string());
        let note = self.ports.text_hold_note(matched);
        // The hold stands without its line.
        let _ = self.ports.add_comment(json!({ "taskId": task_id, "author": "system", "kind": "service", "content": note, "replaces": TEXT_HOLD_OPENING, "once": true }));
    }

    /// The verdict is written once, as the card's own `requires`.
    fn settle_local_files_verdict(self: &Rc<Self>, task_id: &str, verdict: Option<bool>, matched: &str) {
        let patch = |requires: Value| json!({ "taskId": task_id, "actor": "agent", "by": "dispatcher", "patch": { "requires": requires } });
        match verdict {
            Some(false) if self.ports.update(patch(json!([]))).is_ok() => return,
            Some(true) => {
                let os = self.ports.local_capabilities().and_then(|c| text(&c, "os").map(str::to_string));
                let written = match os {
                    Some(os) => self.ports.update(patch(json!([format!("os:{os}")]))).map(|_| ()),
                    None => Ok(()),
                };
                let written = written.and_then(|()| {
                    self.overflow.text_hold_noted.borrow_mut().insert(task_id.to_string());
                    let note = self.ports.verdict_hold_note();
                    self.ports.add_comment(json!({ "taskId": task_id, "author": "system", "kind": "service", "content": note, "replaces": TEXT_HOLD_OPENING, "once": true }))
                });
                if written.is_ok() {
                    return;
                }
            }
            _ => {}
        }
        self.write_text_hold_note(task_id, matched);
    }

    /// `Some({ roots })` while the Mac bridge is on; the card's repo is an extra root.
    pub fn mac_bridge_for(self: &Rc<Self>, task: &Task) -> Option<Value> {
        let roots: Vec<String> = self.repo_of(task).0.filter(|r| !r.is_empty()).into_iter().collect();
        self.ports.mac_bridge_covers(task, &roots)?;
        Some(json!({ "roots": roots }))
    }

    /// `(root, home)`.
    pub fn repo_of(self: &Rc<Self>, task: &Task) -> (Option<String>, String) {
        (self.ports.repo_path_of_task(task.id()), self.ports.home_dir())
    }

    /// The tokens a declared card needs and this machine lacks.
    pub fn local_missing(self: &Rc<Self>, task: &Task) -> Vec<String> {
        let requires = string_list(task, "requires");
        if requires.is_empty() {
            return Vec::new();
        }
        self.ports.local_capabilities().map(|c| self.ports.missing_capabilities(&c, &requires)).unwrap_or_default()
    }

    /// The wait reason of a declared card no free machine can take, naming one
    /// that has what it needs. When the browser its text adds is what no machine
    /// has, the line says so.
    pub fn capability_wait(self: &Rc<Self>, task: &Task, missing: &[String]) -> String {
        let local = self.local_id();
        let card = described(task);
        let others: Vec<Value> = match self.machines() {
            Some(Ok(list)) => list.into_iter().filter(|m| Some(str_of(m, "id")) != local.as_deref()).collect(),
            _ => Vec::new(),
        };
        let (root, home) = self.repo_of(task);
        let bridged = !others.is_empty() && self.ports.needs_mac_bridge(&card, root.as_deref(), &home) && self.bridge_covers(task, &card);
        if let Some(holder) = others.iter().find(|m| self.fits_card(m, &card, bridged)) {
            return self.ports.capability_wait_reason(missing, Some(str_of(holder, "name")));
        }
        let pictureless = self.ports.requires_without_pictures(&card);
        if !others.iter().any(|m| self.ports.machine_fits_requires(m, pictureless.as_deref())) {
            return self.ports.capability_wait_reason(missing, None);
        }
        let what = self.ports.describe_missing(missing);
        format!("serve {what} e un browser, perché il testo o la barra chiede una foto: nessuna macchina ha entrambi. Per sbloccarla: dichiara il browser (TOPICS_DECLARED_TOOLS=browser) su una macchina che ha {what}, oppure togli il requisito") // allow-italian: text a person reads
    }

    /// Whether a machine has what the card needs. `bridged` = the Mac bridge
    /// covers the card, picture included: the cloud then needs no declared browser.
    fn fits_card(self: &Rc<Self>, machine: &Value, card: &Value, bridged: bool) -> bool {
        let requires = if bridged && str_of(machine, "kind") == "cloud" {
            self.ports.requires_without_pictures(card)
        } else {
            self.ports.effective_requires(card)
        };
        self.ports.machine_fits_requires(machine, requires.as_deref())
    }

    fn bridge_covers(self: &Rc<Self>, task: &Task, card: &Value) -> bool {
        self.mac_bridge_for(task).is_some_and(|bridge| self.ports.mac_bridge_covers(card, &string_list(&bridge, "roots")).unwrap_or(false))
    }

    /// The card was sent back once for its pictures and has not read why yet.
    fn owes_picture_round(self: &Rc<Self>, task_id: &str) -> bool {
        let Ok(Some(found)) = self.ports.get(task_id, None) else { return false };
        let Some(comments) = found["comments"].as_array() else { return false };
        pictureless_rounds(comments, |c| self.ports.is_person_word(c)) == 1
    }

    /// Whether a machine outside `skip` can take this card AND photograph it: an
    /// online node with all it needs, or this machine, whose own browser takes
    /// the review shots whether or not it declares one.
    pub fn picture_machine_exists(self: &Rc<Self>, task: &Value, skip: &[String]) -> bool {
        let card = described(task);
        let local = self.local_id();
        let machines = match self.machines() {
            Some(Ok(list)) => list,
            Some(Err(_)) => return true,
            None => Vec::new(),
        };
        let node_fits = machines.iter().any(|m| {
            let id = str_of(m, "id");
            Some(id) != local.as_deref() && str_of(m, "kind") == "node" && yes(m, "online") && !skip.iter().any(|s| s == id) && self.fits_card(m, &card, false)
        });
        if node_fits {
            return true;
        }
        let needs = self.ports.requires_without_pictures(&card).unwrap_or_default();
        match self.ports.local_capabilities() {
            Some(capabilities) => self.ports.missing_capabilities(&capabilities, &needs).is_empty(),
            None => needs.is_empty(),
        }
    }
}
