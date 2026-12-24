//! `task-dispatcher-runs.ts`: the life of one run slot, the waits that hang off
//! it, the drain switch and the human-hold announcements.

use std::rc::Rc;

use serde_json::json;

use crate::api::Task;
use crate::core::Delegation;
use crate::engine::Engine;
use crate::state::CommandWait;
use crate::types::{text, RunSlot, TaskExt};

/// `BACKGROUND_WORK_CAP_MS` of `providers/claude/background-work.ts`.
pub const BACKGROUND_WORK_CAP_MS: i64 = 2 * 60 * 60_000;

impl Engine {
    pub fn drain_block(self: &Rc<Self>) -> Option<String> {
        let shared = self.core.shared.borrow();
        let reason = shared.draining.as_deref().filter(|r| !r.is_empty())?;
        Some(format!("Riavvio del server in arrivo ({reason}): nessun turno nuovo parte finché non è ripartito. Questa card riprende da sola dopo, sulla stessa sessione. Niente è andato perso.")) // allow-italian: note on the card
    }

    /// What will wake the session on its own: `command`, `subagent`, or nothing.
    pub fn wake_owed_by(self: &Rc<Self>, session_key: &str) -> Option<&'static str> {
        if self.ports.awaits_command_wake(session_key) {
            return Some("command");
        }
        if self.ports.awaits_subagent_wake(session_key) {
            return Some("subagent");
        }
        None
    }

    fn command_wake_owed(self: &Rc<Self>, session_key: &str) -> bool {
        self.wake_owed_by(session_key).is_some()
    }

    /// The card's session is owed a command's wake: the card waits for it.
    /// `since_last_row`: no turn end of ours started this wait, so its silence
    /// began at the session's last row.
    pub fn await_command_wake(self: &Rc<Self>, task: &Task, since_last_row: bool) -> bool {
        // A delegated run answers to its own deadline and its single attempt.
        let Some(topic) = task.assigned_topic_id() else { return false };
        if self.delegated_policy(task) != Delegation::Owner {
            return false;
        }
        let session_key = format!("topic:{}", crate::support::utf16_prefix(topic, 8));
        if !self.command_wake_owed(&session_key) {
            return false;
        }
        let task_id = task.id().to_string();
        if !self.core.command_waits.borrow().contains_key(&task_id) {
            let mut since = self.clock();
            if since_last_row {
                since = since.min(self.ports.last_session_row_at(&session_key).unwrap_or(since));
            }
            self.core.command_waits.borrow_mut().insert(task_id.clone(), CommandWait { session_key: session_key.clone(), since });
            // The wake's turn is booked from here when the wait ends: after a
            // restart the ledger is empty, and a row born at the end counts it as 0.
            self.anchor_usage(&task_id, &session_key, task.model());
        }
        true
    }

    /// The waits that are over: the card goes on as after any turn.
    pub fn poll_command_waits(self: &Rc<Self>) {
        let waits: Vec<(String, CommandWait)> = self.core.command_waits.borrow().iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        for (task_id, wait) in waits {
            // The previous card's turn end may have removed or rewritten this entry.
            let Some(since) = self.core.command_waits.borrow().get(&task_id).map(|w| w.since) else { continue };
            if self.ports.is_session_busy(&wait.session_key) {
                let now = self.clock();
                if let Some(live) = self.core.command_waits.borrow_mut().get_mut(&task_id) {
                    live.since = now;
                }
                continue;
            }
            let Ok(found) = self.ports.get(&task_id, None) else { continue };
            let status = found.as_ref().and_then(|f| f.get("task")).map(|t| t.status().to_string());
            let status = status.as_deref();
            if status == Some("in_progress") && self.command_wake_owed(&wait.session_key) && self.clock() - since < BACKGROUND_WORK_CAP_MS {
                continue;
            }
            self.core.command_waits.borrow_mut().shift_remove(&task_id);
            if status != Some("in_progress") && status != Some("review") {
                continue;
            }
            // The wake's turn was not ours, so no turn end of ours booked its
            // tokens; when the card delivered from it, none ever would.
            self.book_usage_floor(&task_id, &wait.session_key, None);
            self.on_turn_end(&task_id, None, Some(json!({ "end": "end_turn" })), true);
        }
    }

    pub fn clear_retry_wait(self: &Rc<Self>, task_id: &str) {
        let timer = self.core.retry_waits.borrow_mut().shift_remove(task_id);
        drop(timer);
    }

    /// The wait has no point any more. With `inherit` its message goes to the
    /// turn that is starting, it does not die with the timer.
    pub fn clear_slot_wait(self: &Rc<Self>, task_id: &str, inherit: bool) {
        self.ports.set_held_resume_block(task_id, None);
        let wait = self.core.slot_waits.borrow_mut().shift_remove(task_id);
        if let Some(wait) = wait {
            drop(wait.timer);
            if inherit && !crate::support::js_trim(&wait.message).is_empty() {
                self.buffer_resume(task_id, &wait.message, wait.comment_ids);
            }
        }
        self.core.waiting_for_slot.borrow_mut().shift_remove(task_id);
        self.core.held_written.borrow_mut().shift_remove(task_id);
    }

    /// Claims the slot for a new run. The id is the owner's proof.
    pub fn begin_run(self: &Rc<Self>, task_id: &str, session_key: &str) -> u64 {
        self.core.held_off_noted.borrow_mut().shift_remove(task_id);
        let run_id = {
            let mut shared = self.core.shared.borrow_mut();
            let id = shared.next_run_id;
            shared.next_run_id += 1;
            id
        };
        // A turn that starts makes the retry that waited for it pointless.
        self.clear_retry_wait(task_id);
        self.core.command_waits.borrow_mut().shift_remove(task_id);
        let slot = RunSlot { run_id, session_key: session_key.to_string(), session_at: self.clock(), dead_sweeps: 0, node: None };
        self.core.in_flight.borrow_mut().insert(task_id.to_string(), slot);
        run_id
    }

    /// Setup finished: the run now has a real session to probe.
    pub fn bind_run_session(self: &Rc<Self>, task_id: &str, run_id: u64, session_key: &str) {
        let now = self.clock();
        if let Some(slot) = self.core.in_flight.borrow_mut().get_mut(task_id).filter(|s| s.run_id == run_id) {
            slot.session_key = session_key.to_string();
            slot.session_at = now;
            slot.dead_sweeps = 0;
        }
    }

    /// True while this run is still the card's owner (not buried, not superseded).
    pub fn owns_run(self: &Rc<Self>, task_id: &str, run_id: u64) -> bool {
        self.core.in_flight.borrow().get(task_id).is_some_and(|s| s.run_id == run_id)
    }

    /// Releases the slot, only if still ours: a zombie never evicts a live run.
    pub fn end_run(self: &Rc<Self>, task_id: &str, run_id: u64) {
        if !self.owns_run(task_id, run_id) {
            return;
        }
        self.core.in_flight.borrow_mut().shift_remove(task_id);
        self.card_weight_finish(task_id);
        {
            let mut shared = self.core.shared.borrow_mut();
            if shared.memory_seat_task_id.as_deref() == Some(task_id) {
                shared.memory_seat_task_id = None;
            }
        }
        self.memory_start_clear_admitted_when_idle(task_id);
        self.clear_no_check_reservation(task_id);
        self.notify_memory_queue();
    }

    pub fn task_waiting_on_session(self: &Rc<Self>, session_key: &str) -> Option<String> {
        self.core.in_flight.borrow().iter().find(|(_, s)| s.session_key == session_key).map(|(id, _)| id.clone())
    }

    /// Transient on purpose: an event, never a column. A persisted chip would
    /// outlive the restart that emptied the question.
    pub fn broadcast_awaiting_human(self: &Rc<Self>, task_id: &str, project_id: &str, waiting: bool, source: &str) {
        self.ports.broadcast(json!({ "type": "task:awaiting-human", "projectId": project_id, "taskId": task_id, "waiting": waiting, "source": source }));
    }

    pub fn on_human_hold_change(self: &Rc<Self>, session_key: &str, held: bool, source: &str) {
        if self.core.human_hold_off.get() {
            return;
        }
        let Some(task_id) = self.task_waiting_on_session(session_key) else { return };
        let Ok(Some(found)) = self.ports.get(&task_id, None) else { return };
        let Some(task) = found.get("task") else { return };
        // Only while the turn is in flight: after the delivery the chip is decided by the turn end.
        if task.status() != "in_progress" {
            return;
        }
        let project_id = text(task, "projectId").unwrap_or("");
        self.broadcast_awaiting_human(&task_id, project_id, held, source);
        let by = format!("{source}:{session_key}");
        if held {
            self.hold_work(&task_id, &by, if source == "ask" { "question" } else { "permission" });
        } else {
            self.release_work(&task_id, &by);
        }
    }

    pub fn unsubscribe_human_hold(self: &Rc<Self>) {
        self.core.human_hold_off.set(true);
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::fake::{with_engine, Fake};

    #[test]
    fn a_zombie_never_owns_the_slot_of_the_run_that_replaced_it() {
        with_engine(Fake::new(), |engine, _| async move {
            let first = engine.begin_run("c1", "");
            engine.bind_run_session("c1", first, "topic:one");
            let second = engine.begin_run("c1", "topic:two");
            assert!(second > first && !engine.owns_run("c1", first) && engine.owns_run("c1", second));
            engine.bind_run_session("c1", first, "topic:late");
            assert_eq!(engine.task_waiting_on_session("topic:two").as_deref(), Some("c1"));
            assert_eq!(engine.task_waiting_on_session("topic:late"), None);
            engine.end_run("c1", first);
            assert!(engine.owns_run("c1", second));
        });
    }

    #[test]
    fn a_question_mid_turn_is_announced_only_for_a_card_at_work() {
        with_engine(Fake::new(), |engine, fake| async move {
            fake.add_card("c1", "p", json!({ "status": "in_progress" }));
            engine.begin_run("c1", "topic:one");
            engine.on_human_hold_change("topic:other", true, "ask");
            engine.on_human_hold_change("topic:one", true, "ask");
            assert_eq!(
                fake.state().broadcasts,
                vec![json!({ "type": "task:awaiting-human", "projectId": "p", "taskId": "c1", "waiting": true, "source": "ask" })]
            );
            engine.unsubscribe_human_hold();
            engine.on_human_hold_change("topic:one", false, "ask");
            assert_eq!(fake.state().broadcasts.len(), 1);
        });
    }

    #[test]
    fn the_work_clock_stays_stopped_until_the_last_source_lets_go() {
        with_engine(Fake::new(), |engine, fake| async move {
            fake.add_card("c1", "p", json!({ "status": "in_progress" }));
            engine.begin_run("c1", "topic:one");
            engine.on_human_hold_change("topic:one", true, "ask");
            engine.hold_work("c1", "cpu:7", "load");
            engine.on_human_hold_change("topic:one", false, "ask");
            let clock = |fake: &Fake| {
                let calls = fake.state().calls.clone();
                calls.into_iter().filter(|c| c[0] == "holdWork" || c[0] == "startWork").map(|c| c[1].clone()).collect::<Vec<_>>()
            };
            assert_eq!(clock(&fake), vec![json!({ "taskId": "c1", "reason": "question" })]);
            // The frozen command died frozen: the next pass lets the card go.
            fake.state().script = json!({ "deadPids": [7] });
            engine.keep_work();
            assert_eq!(clock(&fake).last(), Some(&json!({ "taskId": "c1", "reason": "load" })));
        });
    }

    #[test]
    fn the_drain_is_said_on_the_card_until_it_is_lifted() {
        with_engine(Fake::new(), |engine, _| async move {
            assert_eq!(engine.drain_block(), None);
            engine.core.shared.borrow_mut().draining = Some("deploy".into());
            assert!(engine.drain_block().is_some_and(|s| s.starts_with("Riavvio del server in arrivo (deploy)")));
        });
    }
}
