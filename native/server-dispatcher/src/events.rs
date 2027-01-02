//! `task-dispatcher-events.ts`: the entry points the rest of the server calls.

use std::rc::Rc;

use indexmap::IndexSet;
use serde_json::{json, Value};

use crate::api::{NightStatus, Task, Wait};
use crate::engine::Engine;
use crate::launch::{num, put};
use crate::ports::PortResult;
use crate::support::{self, utf16_prefix, CHIP_BLOCKED, CHIP_QUEUED, PARKED_WAITED_OUT};
use crate::types::{text, TaskExt};

/// `UNASSIGNED_PROJECT_ID` of the task service.
const UNASSIGNED_PROJECT_ID: &str = "_none";

#[derive(Default)]
pub struct EventsState {}

impl Engine {
    pub fn on_enter_todo(self: &Rc<Self>, project_id: &str, task_id: &str) {
        // A fresh entry into Todo is a fresh wait.
        self.forget_overflow_clock(task_id);
        if project_id == UNASSIGNED_PROJECT_ID {
            return;
        }
        self.clear_grace(task_id);
        // With auto dispatch off this is a manual board: no chip, no timer.
        let auto = self.ports.get_board_settings(project_id).is_ok_and(|s| s.get("autoDispatch").and_then(Value::as_bool) == Some(true));
        if !auto {
            return;
        }
        // `None` = the read failed; the card (if any) otherwise.
        let card = || self.ports.card(task_id).ok();
        // Steps are never dispatched: a queued chip would strand on them.
        let Some(found) = card() else { return };
        if found.as_ref().is_some_and(|t| text(t, "parentTaskId").is_some()) {
            return;
        }
        if !self.ports.is_active() {
            let Some(found) = card() else { return };
            if !support::is_mirror_card(found.as_ref()) {
                return;
            }
        }
        // A blocked task waits without a chip; `on_blocker_done` kicks it.
        if self.ports.is_dispatch_blocked(task_id).unwrap_or(false) {
            // A pull request wait ends outside the board, with nobody to release an old binding then:
            // release it now, or the tick skips the card for ever once the pull request is merged.
            let bound = card().flatten().is_some_and(|t| t.get("blockedByPr").is_some_and(|pr| !pr.is_null()) && t.assigned_topic_id().is_some());
            if bound {
                let _ = self.release_and_emit(json!({ "taskId": task_id, "requeue": true }), true);
                if let Ok(Some(painted)) = self.ports.show_pr_wait(task_id) {
                    self.emit(&painted);
                }
            }
            return;
        }
        // A scheduled card is planned, not queued.
        let Some(found) = card() else { return };
        if found.as_ref().and_then(|t| t.get("scheduled")).is_some_and(|s| !matches!(s, Value::Null | Value::Bool(false))) {
            return;
        }
        // "queued" at once; the claim waits out the grace window. A card dragged
        // back keeps a binding the tick would skip: release it.
        if let Some(found) = card() {
            if found.as_ref().is_some_and(|t| t.assigned_topic_id().is_some()) {
                // The task may have moved.
                let _ = self.release_and_emit(json!({ "taskId": task_id, "requeue": true }), true);
            } else if let Ok(queued) = self.ports.set_dispatch_state(json!({ "taskId": task_id, "state": CHIP_QUEUED })) {
                self.emit(&queued);
            }
        }
        let (project, id) = (project_id.to_string(), task_id.to_string());
        let timer = self.set_timeout(self.core.grace_ms, move |engine| {
            let fired = engine.core.grace_timers.borrow_mut().shift_remove(&id);
            drop(fired);
            tokio::task::spawn_local(async move { engine.tick(&project).await });
        });
        self.core.grace_timers.borrow_mut().insert(task_id.to_string(), timer);
    }

    pub fn on_leave_todo(self: &Rc<Self>, task_id: &str) {
        self.clear_grace(task_id);
        self.forget_overflow_clock(task_id);
        // The queued chip goes off also past the grace window, but only with no turn in flight.
        if !self.core.in_flight.borrow().contains_key(task_id) {
            let queued = self.ports.card(task_id).ok().flatten().is_some_and(|t| t.dispatch_state() == Some(CHIP_QUEUED));
            if queued {
                if let Ok(card) = self.ports.set_dispatch_state(json!({ "taskId": task_id, "state": null })) {
                    self.emit(&card);
                }
            }
        }
        self.notify_memory_queue();
    }

    /// The card after it went back to `todo` with its `waiting` chip.
    pub fn defer_wait(self: &Rc<Self>, task_id: &str, wait: Wait) -> PortResult<Task> {
        // A pending grace timer would re-tick the card and defeat the wait.
        self.clear_grace(task_id);
        let mut args = json!({ "taskId": task_id, "reason": wait.reason, "by": "agent", "source": if wait.by_machine { "machine" } else { "agent" } });
        put(&mut args, "minutes", wait.minutes.map(num));
        let (until, mail_wait) = wait.mail.unzip();
        put(&mut args, "until", until);
        put(&mut args, "mailWaitId", mail_wait);
        put(&mut args, "untilTaskId", wait.until_task_id.filter(|u| !u.is_empty()));
        let task = self.ports.defer_for_wait(args)?;
        self.emit(&task);
        // The waited-out park is the only terminal park the service decides: say it.
        if task.dispatch_state() == Some(PARKED_WAITED_OUT) {
            if let Some(parked) = support::parked_edge_event(&task, false, None, Some(PARKED_WAITED_OUT)) {
                self.ports.broadcast(parked);
            }
        }
        Ok(task)
    }

    pub fn on_blocker_done(self: &Rc<Self>, task_id: &str) {
        if !self.core.in_flight.borrow().contains_key(task_id) {
            {
                let mut shared = self.core.shared.borrow_mut();
                if shared.memory_seat_task_id.as_deref() == Some(task_id) {
                    shared.memory_seat_task_id = None;
                }
            }
            self.clear_no_check_reservation(task_id);
        }
        let Ok(dependents) = self.ports.list_blocked_by(task_id) else { return };
        for card in dependents {
            if card.status() != "todo" || text(&card, "parentTaskId").is_some() {
                continue;
            }
            // A card that already delivered is not one that was waiting to start.
            if self.ports.has_delivered_work(&card) {
                continue;
            }
            self.on_enter_todo(card.project_id(), card.id());
        }
    }

    /// The cards at work right now: the only picture, and it dies with the process.
    pub fn mark_interrupted(self: &Rc<Self>, by: &str) -> u32 {
        // A card measured before review has no slot, but the cut is the same.
        let mut ids: IndexSet<String> = self.core.in_flight.borrow().keys().cloned().collect();
        ids.extend(self.remote_lane().measuring_ids());
        if ids.is_empty() {
            return 0;
        }
        let ids: Vec<String> = ids.into_iter().collect();
        match self.ports.mark_interrupted(json!({ "taskIds": ids, "by": by })) {
            Ok(marked) => {
                if marked > 0 {
                    let noun = if marked == 1 { "card tagliata" } else { "card tagliate" }; // allow-italian: dispatcher log
                    self.log(&format!("spegnimento ({by}): {marked} {noun} a meta' turno")); // allow-italian: dispatcher log
                }
                marked
            }
            Err(err) => {
                self.log_error("spegnimento: le card in volo non si sono lasciate marcare", &err); // allow-italian: dispatcher log
                0
            }
        }
    }

    async fn abort_superseded(self: &Rc<Self>, session_key: &str) {
        // The release still closes authority when the abort fails.
        if let Some(abort) = self.ports.abort_turn(session_key, json!("superseded")) {
            let _ = abort.await;
        }
    }

    pub async fn cancel_delegated_task(self: &Rc<Self>, task: &Task, outcome: &str) -> bool {
        let task_id = task.id();
        self.clear_grace(task_id);
        self.clear_retry_wait(task_id);
        self.clear_slot_wait(task_id, false);
        let remote = self.remote_lane().cancel_task(task_id).await;
        match remote {
            Some(true) => {
                self.clear_no_check_reservation(task_id);
                self.record_delegated(task_id, "cancelled", None, Some(outcome));
                return true;
            }
            Some(false) => return false,
            None => {}
        }
        let slot = self.core.in_flight.borrow().get(task_id).map(|s| s.session_key.clone());
        match slot {
            Some(session) => {
                if !session.is_empty() {
                    self.abort_superseded(&session).await;
                }
            }
            None => {
                self.clear_no_check_reservation(task_id);
                if let Some(topic) = task.assigned_topic_id() {
                    self.abort_superseded(&format!("topic:{}", utf16_prefix(topic, 8))).await;
                }
            }
        }
        if task.status() == "todo" {
            let args = json!({ "taskId": task_id, "state": null, "error": "delegated_capability_revoked" });
            if let Ok(card) = self.ports.set_dispatch_state(args) {
                self.emit(&card);
            }
            self.record_delegated(task_id, "cancelled", None, Some(outcome));
            return true;
        }
        if task.status() == "in_progress" {
            // The task may have moved.
            let _ = self.release_and_emit(
                json!({ "taskId": task_id, "requeue": false, "rollbackAttempt": true, "parkState": CHIP_BLOCKED, "reason": "Delegated start authorization was revoked." }),
                true,
            );
            self.record_delegated(task_id, "cancelled", None, Some(outcome));
            return true;
        }
        false
    }

    /// Stops the runs of a revoked capability and says how many. Cards that
    /// cannot be read are an error, never a zero.
    pub async fn revoke_delegated_capability(self: &Rc<Self>, capability_id: &str) -> Result<usize, String> {
        let tasks = self.ports.list(json!({ "scope": "all" })).map_err(|e| format!("delegated runs not stopped, the cards cannot be read: {}", e.message))?;
        let mut canceled = 0;
        for task in tasks {
            if task.get("delegatedStartCapabilityId").and_then(Value::as_str) != Some(capability_id) {
                continue;
            }
            if self.cancel_delegated_task(&task, "capability_revoked").await {
                canceled += 1;
            }
        }
        Ok(canceled)
    }

    pub fn shutdown(self: &Rc<Self>) {
        let grace = std::mem::take(&mut *self.core.grace_timers.borrow_mut());
        drop(grace);
        // A stopped dispatcher must not wake to resume a card on a store that is not its own.
        let waits = std::mem::take(&mut *self.core.slot_waits.borrow_mut());
        for (task_id, wait) in waits {
            drop(wait);
            self.ports.set_held_resume_block(&task_id, None);
        }
        let retries = std::mem::take(&mut *self.core.retry_waits.borrow_mut());
        drop(retries);
        self.core.command_waits.borrow_mut().clear();
        self.core.waiting_for_slot.borrow_mut().clear();
        self.core.held_written.borrow_mut().clear();
        self.core.spend_held_noted.borrow_mut().clear();
        self.core.project_pause_held_noted.borrow_mut().clear();
        self.core.pending_resume.borrow_mut().clear();
        self.unsubscribe_human_hold();
        self.dispose_resume();
    }

    /// Read only: "it is on, so why does nothing start?".
    pub fn night_status(self: &Rc<Self>, project_id: &str) -> NightStatus {
        match self.ports.get_board_settings(project_id) {
            Ok(settings) => self.night_fields(&settings),
            Err(_) => NightStatus {
                enabled: false,
                until: None,
                started_at: None,
                action: "off".into(),
                reason: None,
                load1: 0.0,
                cores: 0,
                busy_sessions: 0,
                ends_in_ms: None,
            },
        }
    }
}
