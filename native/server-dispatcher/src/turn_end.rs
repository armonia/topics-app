//! `task-dispatcher-turn-end.ts`: what happens to the card when its turn ends:
//! requeue, park, hand to review or wait for a command, and the review chip.

use std::rc::Rc;
use std::time::Duration;

use serde_json::{json, Value};

use crate::api::Task;
use crate::core::parse_iso;
use crate::engine::Engine;
use crate::launch::{detach, num, put};
use crate::ports::PortResult;
use crate::support::{
    self, utf16_prefix, CHIP_DELIVERED, CHIP_FAILED, CHIP_NEEDS_INPUT, CHIP_WAITING, EMPTY_REVIEW_AVOIDED, EMPTY_REVIEW_NOTE,
    FREE_PROVIDER_ERRORS, MAX_EMPTY_REVIEW_ROUNDS, RECOVERABLE_DISPATCH_STATES,
};
use crate::types::{text, Pending, ResumeOpts, TaskExt, TurnEndInfo};

/// `PARKED_STOPPED` of the board contract.
const PARKED_STOPPED: &str = "stopped";

#[derive(Default)]
pub struct TurnEndState {}

fn session_of(topic_id: &str) -> String {
    format!("topic:{}", utf16_prefix(topic_id, 8))
}

fn end_of(end: &Value) -> &str {
    end.get("end").and_then(Value::as_str).unwrap_or("")
}

fn cause_of(end: &Value) -> Option<&str> {
    end.get("cause").and_then(Value::as_str)
}

impl Engine {
    fn thread(self: &Rc<Self>, task_id: &str) -> PortResult<Vec<Value>> {
        Ok(self.ports.get(task_id, None)?.and_then(|f| f.get("comments").and_then(Value::as_array).cloned()).unwrap_or_default())
    }

    fn row(self: &Rc<Self>, task_id: &str) -> Option<Task> {
        self.ports.get(task_id, None).ok().flatten().and_then(|f| f.get("task").cloned()).filter(|t| !t.is_null())
    }

    /// The agent's last real comment (status rows are not the agent speaking).
    fn last_agent_comment<'a>(self: &Rc<Self>, comments: &'a [Value]) -> Option<&'a Value> {
        comments.iter().rev().find(|c| self.ports.is_agent_author(c.get("author").and_then(Value::as_str)) && text(c, "kind") == Some("comment"))
    }

    /// Did the agent comment THIS turn, after the newest `…→in_progress` event?
    fn has_fresh_agent_comment(self: &Rc<Self>, task_id: &str) -> bool {
        let Ok(comments) = self.thread(task_id) else { return false };
        let at = |c: &Value| c.get("createdAt").and_then(Value::as_str).and_then(parse_iso);
        let turn_start = comments
            .iter()
            .filter(|c| text(c, "kind") == Some("status") && self.ports.status_event_enters(c.get("content").and_then(Value::as_str).unwrap_or(""), "in_progress"))
            .filter_map(at)
            .max()
            .unwrap_or(0)
            .max(0);
        comments.iter().any(|c| {
            self.ports.is_agent_author(c.get("author").and_then(Value::as_str)) && text(c, "kind") == Some("comment") && at(c).is_some_and(|ts| ts >= turn_start)
        })
    }

    /// `(text, message id)` of the agent's last session prose.
    fn recover_agent_words(self: &Rc<Self>, task: &Task) -> Option<(String, String)> {
        let topic = task.assigned_topic_id()?;
        let (words, id) = self.ports.get_last_agent_text(&session_of(topic))?;
        let words = support::js_trim(&words);
        (!words.is_empty()).then(|| (words.to_string(), id))
    }

    /// A question as the agent's last word = "needs you", anything else = delivered.
    fn review_chip_for(self: &Rc<Self>, task_id: &str) -> &'static str {
        if let Ok(comments) = self.thread(task_id) {
            if let Some(last) = self.last_agent_comment(&comments) {
                if !self.ports.comment_asks_human(last.get("content").and_then(Value::as_str)) {
                    return CHIP_DELIVERED;
                }
            }
        }
        CHIP_NEEDS_INPUT
    }

    /// The agent's last word is an explicit question. A mute thread is not one.
    fn agent_asked_human(self: &Rc<Self>, task_id: &str) -> bool {
        match self.thread(task_id) {
            Ok(comments) => self.last_agent_comment(&comments).is_some_and(|c| self.ports.comment_asks_human(c.get("content").and_then(Value::as_str))),
            Err(_) => true,
        }
    }

    /// A card in review still carrying an active chip with no live turn: its turn
    /// ended without `on_turn_end`, the only writer of the review chip.
    pub fn settle_stranded_review_chip(self: &Rc<Self>, task: &Task) {
        if task.status() != "review" || !RECOVERABLE_DISPATCH_STATES.contains(&task.dispatch_state().unwrap_or("")) {
            return;
        }
        if self.core.in_flight.borrow().contains_key(task.id()) {
            return;
        }
        let state = self.review_chip_for(task.id());
        // Best-effort: the row may have moved.
        if let Ok(card) = self.ports.set_dispatch_state(json!({ "taskId": task.id(), "state": state, "error": null })) {
            self.emit(&card);
        }
    }

    /// The buffered messages as one quotable block, each with the hour it was written.
    fn quote_queued(self: &Rc<Self>, queued: &[Pending]) -> String {
        queued
            .iter()
            .map(|q| {
                let words = support::js_trim(&q.text);
                let quoted = if words.encode_utf16().count() > 220 { format!("{}...", utf16_prefix(words, 220)) } else { words.to_string() };
                format!("{} «{quoted}»", self.ports.user_clock(q.at).2)
            })
            .collect::<Vec<_>>()
            .join(" / ")
    }

    /// Preview first, then slim the worktree: the preview runs inside it.
    fn preview_then_slim(self: &Rc<Self>, task_id: &str) {
        let (ports, task_id) = (self.ports.clone(), task_id.to_string());
        detach(async move {
            if let Some(preview) = ports.prepare_preview(&task_id) {
                let _ = preview.await;
            }
            if let Some(slim) = ports.slim_worktree(&task_id) {
                let _ = slim.await;
            }
        });
    }

    /// The review handling of a card just delivered: chip, preview, slimming.
    fn settle_review(self: &Rc<Self>, task_id: &str) {
        let chip = self.review_chip_for(task_id);
        if let Ok(card) = self.ports.set_dispatch_state(json!({ "taskId": task_id, "state": chip })) {
            self.emit(&card);
        }
        self.preview_then_slim(task_id);
    }

    /// A card entering review through an agent's PATCH. With a turn open, its end
    /// settles the review; a delivery gated in the background lands after that
    /// turn is gone. Only a card wearing a dispatch chip: a chat delivering its
    /// own card keeps its worktree.
    pub fn on_enter_review(self: &Rc<Self>, task_id: &str) {
        if self.core.in_flight.borrow().contains_key(task_id) {
            return;
        }
        let Ok(found) = self.ports.get(task_id, None) else { return };
        let Some(card) = found.and_then(|f| f.get("task").cloned()) else { return };
        if card.status() != "review" || card.dispatch_state().is_none_or(str::is_empty) {
            return;
        }
        self.core.provider_errors.borrow_mut().shift_remove(task_id);
        self.settle_review(task_id);
    }

    fn service_note(self: &Rc<Self>, task_id: &str, content: &str) {
        let _ = self.ports.add_comment(json!({ "taskId": task_id, "author": "system", "kind": "service", "content": content }));
    }

    /// `setTimeout(resume, 0)`: the caller still holds the slot right now.
    fn resume_next_tick(self: &Rc<Self>, task_id: &str, queued: &[Pending]) {
        let engine = self.clone();
        let task_id = task_id.to_string();
        let message = queued.iter().map(|q| q.text.as_str()).collect::<Vec<_>>().join("\n");
        let queued = queued.to_vec();
        tokio::task::spawn_local(async move {
            tokio::time::sleep(Duration::ZERO).await;
            let comment_ids = Some(engine.queued_comment_ids(&queued));
            engine.resume_in_background(task_id, message, ResumeOpts { continuation: false, comment_ids, from_person: false });
        });
    }

    /// `agentBarred`: a person took the card, or does its work.
    pub(crate) fn held_by_a_person(self: &Rc<Self>, task_id: &str) -> bool {
        self.ports.agent_barred(task_id).unwrap_or_else(|err| {
            self.log_error(&format!("owners of {task_id} unreadable: left alone"), &err);
            true
        })
    }

    /// `after_command_wait`: the wait is over and must not start again.
    pub fn on_turn_end(self: &Rc<Self>, task_id: &str, turn_ms: Option<i64>, turn_end: Option<TurnEndInfo>, after_command_wait: bool) {
        let now = self.clock();
        self.core.recently_ended.borrow_mut().insert(task_id.to_string(), now);
        let closed = turn_end.as_ref().is_some_and(|end| end["end"] == "end_turn");
        // Unknown is read as the kindest hypothesis: the agent finished.
        let end = turn_end.unwrap_or_else(|| json!({ "end": "end_turn" }));
        let cur = match self.ports.get(task_id, None) {
            Ok(found) => found.and_then(|f| f.get("task").cloned()).filter(|t| !t.is_null()),
            Err(err) => return self.log_error(&format!("turn end failed for {task_id}"), &err),
        };
        let Some(cur) = cur else {
            self.core.pending_resume.borrow_mut().shift_remove(task_id);
            return;
        };
        // Input buffered mid-turn continues on the same tab. A delivery is not
        // rejected by a message that never saw it, unless the card asked.
        let mut queued = self.core.pending_resume.borrow_mut().shift_remove(task_id).unwrap_or_default();
        // Nor a reply the agent read from the thread while its question was open.
        queued.retain(|q| q.comment_ids.is_empty() || self.ports.replies_held_by_asker(&q.comment_ids).len() < q.comment_ids.len());
        // The answers given on the card meanwhile come from their rows, not from memory: a restart keeps them. The ones
        // this very turn started with are not sent again at once (its error path has its own pace).
        // One its agent read on the card during the turn is delivered already.
        let session = cur.assigned_topic_id().map(session_of);
        let answered = self
            .owed_at_turn_end(task_id, session.as_deref(), closed)
            .filter(|owed| self.core.carried_answers.borrow().get(task_id) != Some(&owed.key))
            .map(|owed| queued.push(Pending { text: owed.text, at: now, comment_ids: owed.comment_ids }))
            .is_some();
        // Taken mid-turn (the take cut it): the card stays as it is, with its topic and
        // worktree. Unreadable owners count as taken: nothing resumes on a guess.
        if cur.status() == "in_progress" && self.held_by_a_person(task_id) {
            if let Ok(card) = self.ports.set_dispatch_state(json!({ "taskId": task_id, "state": null })) {
                self.emit(&card);
            }
            return;
        }
        if !queued.is_empty() && cur.assigned_topic_id().is_some() {
            if cur.status() == "review" {
                let mut reopened = None;
                if answered || self.review_chip_for(task_id) == CHIP_NEEDS_INPUT {
                    reopened = self
                        .ports
                        .review_decision(json!({ "taskId": task_id, "by": "system", "decision": "reject" }))
                        .ok()
                        // The bounce cap can leave the card in review.
                        .filter(|t| t.status() == "in_progress");
                }
                let quote = self.quote_queued(&queued);
                let content = if reopened.is_some() {
                    format!("Riaperta per consegnare all'agent, che aspettava una risposta, il messaggio arrivato mentre chiudeva il turno ({quote}).") // allow-italian: card thread text
                } else {
                    format!("Feedback arrivato mentre l'agent stava consegnando, quindi non l'ha visto ({quote}). La consegna resta in review, decidi tu: se la rifiuti l'agent riprende e rilegge il thread, questo messaggio compreso.") // allow-italian: card thread text
                };
                self.service_note(task_id, &content);
                if let Ok(found) = self.ports.get(task_id, None) {
                    let card = found.and_then(|f| f.get("task").cloned()).filter(|t| !t.is_null()).unwrap_or_else(|| cur.clone());
                    self.emit(&card);
                }
                if reopened.is_some() {
                    return self.resume_next_tick(task_id, &queued);
                }
                // Delivery intact: fall through to the review handling.
            } else if cur.status() == "in_progress" {
                return self.resume_next_tick(task_id, &queued);
            }
        }
        // A wait declared mid-turn: leave its chip, the tick re-dispatches.
        if cur.status() == "todo" && cur.dispatch_state() == Some(CHIP_WAITING) {
            return;
        }
        // Only the LAST turn counts.
        if cur.status() == "review" && end_of(&end) != "error" {
            self.core.provider_errors.borrow_mut().shift_remove(task_id);
        }
        if cur.status() == "review" && end_of(&end) == "error" && cause_of(&end) != Some("process-died") && !self.agent_asked_human(task_id) {
            // The last turn died on a provider error: an empty delivery goes back to the queue.
            let (engine, task_id) = (self.clone(), task_id.to_string());
            return detach(async move { engine.settle_after_provider_error(&task_id, cur).await });
        }
        if cur.status() == "review" {
            return self.settle_review(task_id);
        }
        // Delivered, gates still running: the agent was told to stop. The pass
        // moves the card, a refusal wakes it. Nothing to nudge or count.
        if cur.status() == "in_progress" && self.ports.delivery_in_flight(task_id) {
            return;
        }
        if cur.status() == "in_progress" {
            // The conversation is still there: CONTINUE it instead of re-kicking.
            if cur.assigned_topic_id().is_some() && self.ports.should_resume(&end) && self.continue_turn(task_id, &cur, turn_ms, &end, after_command_wait) {
                return;
            }
            let (engine, task_id) = (self.clone(), task_id.to_string());
            return detach(async move { engine.deliver_exhausted(&task_id, cur, end).await });
        }
        // These two parks announce themselves: keep their chip.
        if cur.dispatch_state() == Some(PARKED_STOPPED) || cur.dispatch_state() == Some(support::PARKED_WAITED_OUT) {
            return;
        }
        // Moved by hand mid-turn: a failure must still be said on the card.
        if cur.status() != "done" && end_of(&end) != "end_turn" && self.ports.consumes_attempt(&end) {
            let why = format!("{}. La card era stata spostata a mano mentre il turno girava: il tentativo e' finito qui, non e' stato rimesso in coda.", self.ports.describe_turn_end(&end)); // allow-italian: card thread text
            if let Ok(card) = self.ports.set_dispatch_state(json!({ "taskId": task_id, "state": CHIP_FAILED, "error": why })) {
                self.emit(&card);
            }
            self.service_note(task_id, &why);
            if let Some(parked) = support::parked_edge_event(&cur, false, Some(&why), Some(CHIP_FAILED)) {
                self.ports.broadcast(parked);
            }
            return;
        }
        if let Ok(card) = self.ports.set_dispatch_state(json!({ "taskId": task_id, "state": null })) {
            self.emit(&card);
        }
    }

    /// A card in progress whose turn may be resumed. `false`: the budget is spent.
    fn continue_turn(self: &Rc<Self>, task_id: &str, cur: &Task, turn_ms: Option<i64>, end: &Value, after_command_wait: bool) -> bool {
        // Ended on a command that will wake it: no nudge, no attempt.
        if !after_command_wait && self.await_command_wake(cur, false) {
            let cap_hours = (crate::runs::BACKGROUND_WORK_CAP_MS as f64 / 3_600_000.0).round() as i64;
            let waker = if cur.assigned_topic_id().and_then(|t| self.wake_owed_by(&session_of(t))) == Some("subagent") {
                "un sotto-agente lanciato con spawn_agent" // allow-italian: card thread text
            } else {
                "un comando lanciato con run_command" // allow-italian: card thread text
            };
            let note = format!("{}: {waker} sveglierà la sessione. La card aspetta quella sveglia (al massimo {cap_hours} ore di silenzio), nessun tentativo consumato.", self.ports.describe_turn_end(end)); // allow-italian: card thread text
            self.service_note(task_id, &note);
            return true;
        }
        let cap = self.attempt_cap(cur);
        let backoff = self.backoff_ms(cur.project_id());
        let mut free = !self.ports.consumes_attempt(end);
        // A wall that names its end is a wait, not a failed attempt.
        if end_of(end) == "error" && self.ports.set_board_hold_from_reset(end.get("detail").and_then(Value::as_str)) {
            free = true;
        }
        // `process-died` is the liveness net: it is never forgiven.
        if end_of(end) == "error" && cause_of(end) != Some("process-died") {
            let n = self.core.provider_errors.borrow().get(task_id).copied().unwrap_or(0) + 1;
            self.core.provider_errors.borrow_mut().insert(task_id.to_string(), n);
            if n <= FREE_PROVIDER_ERRORS {
                free = true;
            }
        } else {
            self.core.provider_errors.borrow_mut().shift_remove(task_id);
        }
        let bumped = if free {
            self.row(task_id)
        } else {
            self.ports.bump_dispatch_attempt(json!({ "taskId": task_id, "maxAttempts": cap })).ok().flatten()
        };
        let Some(bumped) = bumped else { return false };
        // A turn that fell to a fault waits before resuming; a turn in flight always does.
        let outage = end_of(end) == "error"
            || cause_of(end) == Some("turn-in-flight")
            || turn_ms.is_some_and(|ms| ms < i64::try_from(backoff).unwrap_or(i64::MAX));
        let attempts = bumped.get("dispatchAttempts").cloned().unwrap_or(Value::Null);
        let attempt = if free { format!("tentativo {attempts}/{cap}, non conteggiato") } else { format!("tentativo {attempts}/{cap}") }; // allow-italian: card thread text
        let why = self.ports.describe_turn_end(end);
        let note = if outage {
            format!("{why}: riprovo tra {}s sulla stessa sessione ({attempt}).", (backoff as f64 / 1000.0).round()) // allow-italian: card thread text
        } else {
            format!("{why}: l'agent continua sulla stessa sessione ({attempt}).") // allow-italian: card thread text
        };
        self.service_note(task_id, &note);
        self.emit(&bumped);
        // The timer is registered, or the reconcile poll resumes the card early.
        self.clear_retry_wait(task_id);
        // A spent usage window has a published end: the card waits for it.
        let held_until = self.task_plan_wait(&bumped, None, false, false).and_then(|w| w.until_ms).unwrap_or(0);
        let hold_ms = u64::try_from(held_until - self.clock()).unwrap_or(0);
        let wait_ms = if outage { backoff.max(hold_ms) } else { 0 };
        let id = task_id.to_string();
        let timer = self.set_timeout(wait_ms, move |engine| {
            let resumed = engine.core.retry_waits.borrow_mut().shift_remove(&id);
            drop(resumed);
            engine.resume_in_background(id, String::new(), ResumeOpts { continuation: true, comment_ids: None, from_person: false });
        });
        self.core.retry_waits.borrow_mut().insert(task_id.to_string(), timer);
        let at = self.clock() + i64::try_from(wait_ms).unwrap_or(0);
        self.broadcast_retry_wait(&bumped, &json!({ "at": at, "attempt": attempts, "cap": cap, "free": free, "end": end }));
        true
    }

    async fn capture(self: &Rc<Self>, task_id: &str) {
        // Never block on git.
        if let Some(capture) = self.ports.capture_delivery(task_id) {
            let _ = capture.await;
        }
    }

    async fn uncommitted(self: &Rc<Self>, task_id: &str) -> Option<Vec<String>> {
        match self.ports.uncommitted_in_worktree(task_id) {
            Some(read) => read.await.ok().flatten(),
            None => None,
        }
    }

    /// The card sits in review and the last turn died on the provider.
    async fn settle_after_provider_error(self: Rc<Self>, task_id: &str, cur: Task) {
        self.capture(task_id).await;
        let task = self.row(task_id).unwrap_or(cur);
        if task.status() != "review" {
            return;
        }
        let files = task.get("deliveryFilesChanged").and_then(Value::as_f64).unwrap_or(0.0) != 0.0;
        let dirty = if files { None } else { self.uncommitted(task_id).await };
        let empty = !files && dirty.as_ref().is_none_or(Vec::is_empty);
        self.core.provider_errors.borrow_mut().shift_remove(task_id);
        if !empty {
            return self.settle_review(task_id);
        }
        let comments = match self.thread(task_id) {
            Ok(comments) => comments,
            Err(err) => return self.log_error(&format!("empty review check failed for {task_id}"), &err),
        };
        let rounds = support::empty_review_rounds(&comments) + 1;
        // Read BEFORE the release unbinds the topic: the next automatic pick skips it.
        let failed = task
            .assigned_topic_id()
            .and_then(|t| self.ports.topic_model_selection(t))
            .and_then(|s| text(&s, "provider").map(str::to_string));
        let base = format!("{EMPTY_REVIEW_NOTE}: nessun commit e nessun file toccato (giro {rounds}/{MAX_EMPTY_REVIEW_ROUNDS})."); // allow-italian: card thread text
        let release = |args: Value| {
            if let Err(err) = self.release_and_emit(args, true) {
                self.log_error(&format!("empty review release failed for {task_id}"), &err);
            }
        };
        if rounds >= MAX_EMPTY_REVIEW_ROUNDS as usize {
            // A card in review cannot be parked directly: out of review first, then park.
            release(json!({ "taskId": task_id, "requeue": true, "rollbackAttempt": true }));
            release(json!({ "taskId": task_id, "requeue": false, "parkState": CHIP_FAILED, "reason": format!("{base} Parcheggiata in backlog: il provider continua a fallire.") })); // allow-italian: park reason
            return;
        }
        let next = match failed {
            Some(provider) => format!(" e riparte su un altro provider, se ce n'è uno libero ({EMPTY_REVIEW_AVOIDED}{provider})"), // allow-italian: card thread text
            None => " e riparte".to_string(), // allow-italian: card thread text
        };
        release(json!({ "taskId": task_id, "requeue": true, "rollbackAttempt": true, "reason": format!("{base} Non va in review: torna in coda{next}.") })); // allow-italian: requeue reason
    }

    /// The budget is spent and the turn never reached review on its own: look at
    /// what it produced before saying there is nothing.
    async fn deliver_exhausted(self: Rc<Self>, task_id: &str, cur: Task, end: Value) {
        self.capture(task_id).await;
        // The row read again: the capture just wrote it.
        let task = self.row(task_id).unwrap_or(cur);
        let fresh = self.has_fresh_agent_comment(task.id());
        let recovered = if fresh { None } else { self.recover_agent_words(&task) };
        let needs_human = self.ports.needs_human(&end);
        let turns = task.get("dispatchAttempts").cloned().unwrap_or(Value::Null);
        let why = self.ports.describe_turn_end(&end);
        if task.assigned_topic_id().is_none() || !(fresh || recovered.is_some() || needs_human) {
            let reason = format!("{why}. Nessun output dopo {turns} tentativi: parcheggiato in backlog."); // allow-italian: park reason
            if let Err(err) = self.release_and_emit(json!({ "taskId": task_id, "requeue": false, "parkState": CHIP_FAILED, "reason": reason }), true) {
                self.log_error(&format!("park failed for {task_id}"), &err);
            }
            return;
        }
        let no_files = task.get("deliveryFilesChanged").and_then(Value::as_f64).unwrap_or(0.0) == 0.0;
        let nothing = text(&task, "deliveryBranch").is_none() && no_files;
        // Nothing in history does not mean nothing on disk.
        let dirty = if no_files { self.uncommitted(task_id).await } else { None };
        let uncommitted = dirty.as_ref().filter(|d| nothing && !d.is_empty());
        let lower = why.to_lowercase();
        let base = if needs_human {
            format!("{why}. Nessun ritentativo automatico può sbloccarlo.") // allow-italian: card thread text
        } else if let Some(files) = uncommitted {
            let more = if files.len() > 6 { ", …" } else { "" };
            let head = files.iter().take(6).cloned().collect::<Vec<_>>().join(", ");
            format!("Il turno e' finito prima del commit: {turns} turni, nessun commit, ma nel worktree ci sono {} file modificati ({head}{more}). L'ultimo turno e' finito cosi': {lower}.", files.len()) // allow-italian: card thread text
        } else if nothing {
            format!("Nessun lavoro consegnato: {turns} turni, nessun ramo e nessun file toccato. L'ultimo e' finito cosi': {lower}.") // allow-italian: card thread text
        } else {
            format!("L'agent ha lavorato {turns} turni ma non ha spostato il task in review da solo.") // allow-italian: card thread text
        };
        // The next move is written by whoever knows where the card landed.
        let next_move = if needs_human {
            "L'ho portato in review perché lo guardi tu (rimandandolo indietro riparte sulla stessa sessione)." // allow-italian: card thread text
        } else if uncommitted.is_some() {
            "Quel lavoro non e' perduto: rimandalo indietro e riparte sulla stessa sessione, nello stesso worktree, e la prima cosa che deve fare e' committare." // allow-italian: card thread text
        } else if nothing {
            "Non c'e' un diff da guardare: rimandalo avanti e riparte sulla stessa sessione, oppure prendilo in mano tu." // allow-italian: card thread text
        } else {
            "L'ho portato io in review: valuta cosa ha prodotto, oppure rimandalo indietro (un rifiuto lo fa ripartire sulla stessa sessione)." // allow-italian: card thread text
        };
        let reason = match &recovered {
            Some((words, _)) => format!("{base}\n\nUltime parole dell'agent (recuperate dalla sessione): {words}"), // allow-italian: card thread text
            None => base,
        };
        // A visible card needs its capture BEFORE the delivery gate.
        let visible = task.get("labels").and_then(Value::as_array).is_some_and(|l| l.iter().any(|l| text(l, "label") == Some("visibile")));
        if visible {
            let preview = support::js_trim(task.get("previewImage").and_then(Value::as_str).unwrap_or(""));
            if preview.is_empty() || self.ports.is_delivery_sheet_path(preview) {
                if let Some(prepare) = self.ports.prepare_preview(task_id) {
                    let _ = prepare.await;
                }
            }
        }
        let mut args = json!({
            "taskId": task_id,
            "reason": reason,
            "nextMove": next_move,
            "cause": if needs_human { "model_refused" } else { "retries_exhausted" },
            "uncommittedFiles": dirty.as_ref().map(|d| num(d.len() as f64)),
            "messageId": null,
        });
        put(&mut args, "messageId", recovered.map(|(_, id)| id));
        match self.ports.deliver_to_review_by_system(args) {
            Ok(delivered) => {
                self.emit(&delivered);
                self.ring_review_ready(&delivered);
                self.preview_then_slim(task_id);
            }
            Err(err) => self.log_error(&format!("deliverToReviewBySystem failed for {task_id}"), &err),
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::fake::{with_engine, Fake};

    #[test]
    fn the_parks_that_announce_themselves_keep_their_chip() {
        with_engine(Fake::new(), |engine, fake| async move {
            for (id, status, chip) in [("c1", "backlog", "stopped"), ("c2", "backlog", "waited_out"), ("c3", "todo", "waiting")] {
                fake.add_card(id, "p", json!({ "status": status, "dispatchState": chip }));
                engine.on_turn_end(id, None, Some(json!({ "end": "cancelled", "cause": "user" })), false);
                assert_eq!(fake.card(id)["dispatchState"], chip);
            }
            assert!(fake.state().comments.is_empty());
        });
    }

    /// The take cuts the turn: its end must not start the agent again.
    #[test]
    fn a_card_taken_mid_turn_stays_where_it_is() {
        with_engine(Fake::new(), |engine, fake| async move {
            fake.add_card("c1", "p", json!({ "status": "in_progress", "assignedTopicId": "abcdefgh-1", "dispatchState": "working", "dispatchAttempts": 1, "agentBarred": true }));
            let message = crate::types::Pending { text: "and also".into(), at: 0, comment_ids: Vec::new() };
            engine.core.pending_resume.borrow_mut().insert("c1".into(), vec![message]);
            engine.on_turn_end("c1", Some(5), Some(json!({ "end": "cancelled", "cause": "user" })), false);
            let card = fake.card("c1");
            assert_eq!((&card["status"], &card["assignedTopicId"], &card["dispatchState"]), (&json!("in_progress"), &json!("abcdefgh-1"), &json!(null)));
            assert!(engine.core.retry_waits.borrow().is_empty() && fake.state().comments.is_empty());
        });
    }

    /// In progress with no turn, or in Todo: a person's card is left as it is.
    #[test]
    fn the_rounds_leave_a_persons_card_alone() {
        with_engine(Fake::new(), |engine, fake| async move {
            for (id, status, chip) in [("c1", "in_progress", json!("working")), ("c2", "todo", json!(null)), ("c3", "todo", json!(null))] {
                fake.add_card(id, "p", json!({ "status": status, "dispatchState": chip, "assignedTopicId": if id == "c1" { json!("abcdefgh-1") } else { json!(null) }, "dispatchAttempts": if id == "c3" { 99 } else { 0 }, "agentBarred": true }));
            }
            let before: Vec<_> = ["c1", "c2", "c3"].map(|id| fake.card(id)).into();
            engine.reconcile(true).await;
            assert_eq!(["c1", "c2", "c3"].map(|id| fake.card(id)).to_vec(), before);
            assert!(fake.state().comments.is_empty() && engine.core.retry_waits.borrow().is_empty());
        });
    }

    /// @covers ASK-03
    /// The reply its asker read from the thread does not follow as a message, queued or not.
    #[test]
    fn a_reply_already_read_from_the_thread_is_not_sent_again() {
        with_engine(Fake::new(), |engine, fake| async move {
            fake.add_card("c1", "p", json!({ "status": "in_progress", "assignedTopicId": "abcdefgh-1", "dispatchAttempts": 1 }));
            fake.state().held_replies = vec!["read".into()];
            let sent = |fake: &Fake, words: &str| fake.state().turns.iter().filter(|(_, said)| said.contains(words)).count();
            let queued = crate::types::Pending { text: "queued-reply".into(), at: 0, comment_ids: vec!["read".into()] };
            engine.core.pending_resume.borrow_mut().insert("c1".into(), vec![queued]);
            engine.on_turn_end("c1", Some(5), Some(json!({ "end": "done" })), false);
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            assert_eq!(sent(&fake, "queued-reply"), 0);
            fake.add_card("c2", "p", json!({ "status": "in_progress", "assignedTopicId": "ijklmnop-2", "dispatchAttempts": 1 }));
            let opts = |id: &str| crate::types::ResumeOpts { continuation: false, comment_ids: Some(vec![id.into()]), from_person: true };
            engine.resume("c2", "direct-reply", opts("read")).await;
            assert_eq!(sent(&fake, "direct-reply"), 0);
            // Words written afterwards are another comment, and go out once.
            // Spawned: the fake keeps a turn open until the test finishes it.
            let (running, again) = (engine.clone(), opts("new"));
            tokio::task::spawn_local(async move { running.resume("c2", "written-again", again).await });
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            assert_eq!(sent(&fake, "written-again"), 1);
        });
    }

    /// Crosses the queue part.
    #[test]
    fn a_delivery_is_not_rejected_by_a_message_that_never_saw_it() {
        with_engine(Fake::new(), |engine, fake| async move {
            fake.add_card("c1", "p", json!({ "status": "review", "assignedTopicId": "abcdefgh-1" }));
            fake.state().comments.insert("c1".into(), vec![json!({ "author": "agent", "kind": "comment", "content": "Done." })]);
            let message = crate::types::Pending { text: "and also".into(), at: 0, comment_ids: Vec::new() };
            engine.core.pending_resume.borrow_mut().insert("c1".into(), vec![message]);
            engine.on_turn_end("c1", None, None, false);
            assert_eq!(fake.card("c1")["status"], "review");
            assert_eq!(fake.card("c1")["dispatchState"], "delivered");
        });
    }

    /// Crosses the queue part.
    #[test]
    fn a_turn_that_fell_short_resumes_on_the_same_session_and_is_charged_once() {
        with_engine(Fake::new(), |engine, fake| async move {
            fake.add_card("c1", "p", json!({ "status": "in_progress", "assignedTopicId": "abcdefgh-1", "dispatchAttempts": 1 }));
            engine.on_turn_end("c1", Some(5), Some(json!({ "end": "max_tokens" })), false);
            assert_eq!(fake.card("c1")["dispatchAttempts"], 2);
            assert!(engine.core.retry_waits.borrow().contains_key("c1"));
        });
    }
}
