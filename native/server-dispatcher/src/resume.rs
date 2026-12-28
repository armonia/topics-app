//! `task-dispatcher-resume.ts`: a message back to the card's own session, the
//! gate that holds it, and the adoption of a turn that survived a restart.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::rc::Rc;
use std::sync::Arc;
use std::task::{Context, Waker};

use serde_json::{json, Value};

use crate::api::Task;
use crate::core::Delegation;
use crate::delegated::{run_with_delegated_deadline, DelegatedPolicy};
use crate::engine::Engine;
use crate::overflow::OverflowRound;
use crate::ports::{LiveWorktree, PortError, PortResult, Ports};
use crate::ports_helpers::{BoxFut, DelegatedHost};
use crate::resume_rules::*;
use crate::state::{HeldWrite, SlotWait};
use crate::support::{
    hold_key, is_mirror_card, js_trim, user_clock_line, utf16_prefix, CHIP_QUEUED, CHIP_WORKING, HELD_RESUME_REFRESH_MS, RESUME_SLOT_RETRY_MS, RESUME_WAIT_OPENINGS,
    WAITING_MEMORY,
};
use crate::types::{text, ResumeOpts, TaskExt};

const PAUSED_SENTENCE: &str = "In pausa: limite del progetto"; // allow-italian: task queue reason

#[derive(Default)]
pub struct ResumeState {
    /// Cards whose pending resume carries a person's message: the pause never holds it.
    person_wrote: RefCell<HashSet<String>>,
    /// When each resume was first seen held by memory, pressure or the local cap.
    held_since: RefCell<HashMap<String, i64>>,
    /// The last reading of each held card's worktree.
    probed: RefCell<HashMap<String, Probed>>,
    /// `dispose()`: the project-resumed subscription is gone.
    disposed: Cell<bool>,
}

/// A held resume asks again every few seconds, and reading its worktree is four
/// `git` processes: with thirty held cards, eighteen of them a second.
struct Probed {
    at: i64,
    topic: Option<String>,
    /// `None`: the card has no worktree here.
    live: Option<LiveWorktree>,
}

/// A call that nobody awaits (`void promise`): it runs up to its first await
/// NOW, as in JS, so `in_flight` and `slot_waits` already say what it did when
/// this returns; the rest goes on in a task of its own.
pub(crate) fn start_now(future: impl Future<Output = ()> + 'static) {
    let mut future = Box::pin(future);
    if future.as_mut().poll(&mut Context::from_waker(Waker::noop())).is_pending() {
        tokio::task::spawn_local(future);
    }
}

/// `"topic:" + assignedTopicId.slice(0, 8)`.
pub(crate) fn topic_session_key(topic_id: &str) -> String {
    format!("topic:{}", utf16_prefix(topic_id, 8))
}

/// The resume envelope (`buildResume`).
pub fn resume_prompt(task_id: &str, human_message: &str, has_bar: bool, clock_line: &str) -> String {
    let message = js_trim(human_message);
    let mut lines = vec![
        format!("Human update on task `{task_id}`:"),
        if message.is_empty() { "(no text, carry on with your own judgement)".to_string() } else { message.to_string() },
        String::new(),
        format!("Before you resume, run get_task(task_id=\"{task_id}\"): the human may have added steps, or comments on steps, while you were stopped. Open steps = your work (close them with status=\"done\")."),
        format!("Carry on with the work. On delivery, BEFORE moving to review, ALWAYS write a summary comment for THIS turn with comment_task (1-2 sentences: what you did now, where to look \u{2014} or \"nothing new\" with the reason). THEN update_task(task_id=\"{task_id}\", status=\"review\"). Without a comment from this turn the server refuses the review."),
        REVIEW_CARD_RULE.to_string(),
    ];
    if has_bar {
        lines.push(ACCEPTANCE_BAR_RULE.to_string());
    }
    lines.push(PREVIEW_RULE.to_string());
    lines.push(RECOMMENDED_OPTION_RULE.to_string());
    lines.push(format!("- {REAL_DATA_RULE}"));
    lines.push(clock_line.to_string());
    lines.push(format!("If you committed landable code, offer ONLY options=[\"{LAND_ACTION_LABEL}\"] \u{2192} the system does the LOCAL merge onto main (no push). You never do a git merge/push. Publishing online is separate, the human does it from the board's \"Pubblica\" control: do NOT propose it. No option at all if there is no committed code.")); // allow-italian: the name of a board control
    lines.join("\n")
}

/// The auto-continuation after a turn that ended without reaching review (`buildContinueNudge`).
pub fn continue_nudge(task_id: &str, last_chance: bool) -> String {
    if last_chance {
        return [
            format!("LAST TURN on `{task_id}`: do not start new work and do not keep investigating."),
            format!("Deliver NOW what you have \u{2014} get_task(task_id=\"{task_id}\"), then ONE summary comment with comment_task (the plan if this is plan-first, or the partial state/result: what you did, what is missing), then update_task(task_id=\"{task_id}\", status=\"review\")."),
            "If you do not deliver, the task is handed to the human as it is anyway: better that you deliver it with a clear summary.".to_string(),
        ]
        .join("\n");
    }
    [
        "Your previous turn on this task was interrupted \u{2014} no fault of yours, the work done so far is valid.".to_string(),
        format!("Resume where you were: get_task(task_id=\"{task_id}\") to review your steps and the comments, mark done the steps you already completed, then continue ONLY the remaining work (do not start over)."),
        format!("As soon as you have a plan or a valid partial result, deliver it IMMEDIATELY (do not wait to finish everything): ONE summary comment with comment_task, then update_task(task_id=\"{task_id}\", status=\"review\")."),
    ]
    .join("\n")
}

/// What holds a resume.
struct Hold {
    reason: String,
    /// `paused`, `resources`, `spend`, `pressure`, or `None` for a hold that is the card's own.
    kind: Option<&'static str>,
    floor: Option<String>,
    slot: Option<String>,
}

impl Hold {
    fn of(reason: impl Into<String>, kind: Option<&'static str>) -> Hold {
        Hold { reason: reason.into(), kind, floor: None, slot: None }
    }
}

/// `deps.abortTurn` and the human-hold predicate, as the delegated deadline asks them.
struct TurnHost {
    ports: Arc<dyn Ports>,
}

impl DelegatedHost for TurnHost {
    fn clock(&self) -> i64 {
        self.ports.now_ms()
    }
    fn is_human_hold(&self, session_key: &str) -> bool {
        self.ports.resume_is_human_hold(session_key)
    }
    fn can_abort_turn(&self) -> bool {
        self.ports.resume_can_abort_turn()
    }
    fn abort_turn(&self, session_key: String, cause: &'static str) -> BoxFut<'static, ()> {
        let abort = self.ports.abort_turn(&session_key, json!(cause));
        Box::pin(async move {
            if let Some(abort) = abort {
                let _ = abort.await;
            }
        })
    }
}

/// `isSqliteBusy` of `lib/sqlite-busy.ts`.
pub fn is_sqlite_busy(error: &PortError) -> bool {
    let text = format!("{} {}", error.code.as_deref().unwrap_or(""), error.message).to_lowercase();
    ["sqlite_busy", "sqlite_locked", "database is locked"].iter().any(|needle| text.contains(needle))
}

/// `max(1, minutes) * 60_000` of a board setting.
fn minutes_ms(minutes: f64) -> i64 {
    (minutes.max(1.0) * 60_000.0) as i64
}

impl Engine {
    /// The subscription to the project pause is `Handle::project_resumed`: nothing to open here.
    pub fn resume_init(self: &Rc<Self>) {}

    pub fn build_resume(self: &Rc<Self>, task: &Task, message: &str) -> String {
        let has_bar = task.get("bar").is_some_and(|bar| match bar {
            Value::Null | Value::Bool(false) => false,
            Value::String(s) => !s.is_empty(),
            Value::Number(n) => n.as_f64() != Some(0.0),
            _ => true,
        });
        let clock_line = user_clock_line(self.ports.as_ref(), self.clock());
        resume_prompt(task.id(), message, has_bar, &clock_line)
    }

    /// The nudge through the claim on the task; if the service does not answer, the whole text goes.
    fn claimed_nudge(self: &Rc<Self>, task_id: &str, nudge: String) -> String {
        match self.ports.claim_nudge(json!({ "taskId": task_id, "text": nudge })) {
            Ok(claimed) if !claimed.is_empty() => claimed,
            _ => nudge,
        }
    }

    fn card_of(self: &Rc<Self>, task_id: &str) -> PortResult<Option<Task>> {
        Ok(self.ports.get(task_id, None)?.and_then(|found| found.get("task").filter(|t| !t.is_null()).cloned()))
    }

    /// What holds a resume, in the order its door asks.
    fn resume_hold(self: &Rc<Self>, t: &Task, person_wrote: bool) -> Option<Hold> {
        // A person's message is never held by the project pause. Fail open.
        if !person_wrote && self.ports.project_paused(Some(t.project_id())).unwrap_or(false) {
            return Some(Hold::of(PAUSED_SENTENCE, Some("paused")));
        }
        let plan = self.task_plan_wait(t, None, false, false);
        if let Some(plan) = &plan {
            // A bound session cannot change engine: a wall of days opens a new session on another engine.
            if self.on_wall(t, plan) == Some("moved") {
                return Some(Hold::of("Cambio motore: la card riparte con una sessione nuova.", None)); // allow-italian: task queue reason
            }
        }
        if let Some(plan) = plan {
            return Some(Hold { reason: plan.reason, kind: None, floor: None, slot: plan.slot });
        }
        if let Some(drain) = self.drain_block() {
            return Some(Hold::of(drain, None));
        }
        let floor = self.admission_verdict_now();
        if let Some(reason) = text(&floor, "reason") {
            let kind = text(&floor, "kind");
            if !(kind == Some("memory") && self.light_memory_pass(t)) {
                return Some(Hold { reason: reason.to_string(), kind: Some("resources"), floor: kind.map(str::to_string), slot: None });
            }
        }
        if let Some(day) = self.spend_day_block().filter(|d| !d.is_empty()) {
            return Some(Hold::of(self.ports.resume_day_spend_sentence(&day), Some("spend")));
        }
        if let Some(card) = self.spend_task_block(t.get("agentCostCents").and_then(Value::as_f64)).filter(|c| !c.is_empty()) {
            return Some(Hold::of(card, None));
        }
        if let Some(pressure) = self.pressure_block().filter(|p| !p.is_empty()) {
            let memory_axis = self.core.shared.borrow().last_pressure_axis.as_deref() == Some("memory");
            if !(memory_axis && self.light_memory_pass(t)) {
                return Some(Hold::of(pressure, Some("pressure")));
            }
        }
        // LAST, because asking takes a place. `pressure`, so a card held here long enough moves to another machine.
        let topic = t.assigned_topic_id().filter(|_| !person_wrote)?;
        let session = format!("topic:{}", topic.chars().take(8).collect::<String>());
        let full = self.ports.machine_turns_hold(&session)?;
        let Some(hot) = self.ports.machine_hot() else { return Some(Hold::of(full, Some("pressure"))) };
        if !self.heat_lets(t.id()) {
            return Some(Hold::of(hot, Some("pressure")));
        }
        self.core.heat_gate.borrow_mut().took(t.id());
        self.ports.release_place(&session);
        None
    }

    /// `resume` from a timer or a poll, where nobody awaits it. It runs up to its
    /// first await before this returns.
    pub fn resume_in_background(self: &Rc<Self>, task_id: String, message: String, opts: ResumeOpts) {
        let engine = self.clone();
        start_now(async move { engine.resume(&task_id, &message, opts).await });
    }

    /// A busy database skips this pass: the run is free, so the next poll resumes
    /// the card. BUN DEFECT: any other error was an unhandled rejection (the
    /// server exited); here it is logged.
    pub async fn resume(self: &Rc<Self>, task_id: &str, message: &str, opts: ResumeOpts) {
        if let Err(error) = self.resume_pass(task_id, message, opts).await {
            if is_sqlite_busy(&error) {
                self.log_error(&format!("[sqlite-busy] resume of task {task_id}: database busy, this pass skipped"), &error);
            } else {
                self.log_error(&format!("resume of task {task_id} failed"), &error);
            }
        }
    }

    async fn resume_pass(self: &Rc<Self>, task_id: &str, human_message: &str, opts: ResumeOpts) -> PortResult<()> {
        // A person's message marks the card until a turn starts.
        if opts.from_person {
            self.resume.person_wrote.borrow_mut().insert(task_id.to_string());
        }
        let found = self.card_of(task_id)?;
        let forget_person = || self.resume.person_wrote.borrow_mut().remove(task_id);
        if let Some(t) = &found {
            if !self.ports.is_active() && !is_mirror_card(Some(t)) {
                forget_person();
                return Ok(());
            }
        }
        // Moved to in_progress by the caller and still bound to its topic; anything else has nothing to resume.
        let bound = found.as_ref().filter(|t| t.status() == "in_progress").and_then(|t| t.assigned_topic_id().map(|topic| (t.clone(), topic.to_string())));
        let Some((t, topic_id)) = bound else {
            self.clear_slot_wait(task_id, false);
            forget_person();
            if let Some(t) = &found {
                self.settle_stranded_review_chip(t);
            }
            return Ok(());
        };
        let policy = self.delegated_policy(&t);
        if policy == Delegation::Invalid {
            self.clear_slot_wait(task_id, false);
            forget_person();
            self.cancel_delegated_task(&t, "delegated_authority_invalid").await;
            return Ok(());
        }
        // "I'll take it" and `work = person` hold every resume, a person's message included: it
        // stays in the thread and is read when the card is given back (KANBAN-RECON-04).
        // Another computer holds it and nobody here can talk to it: the message stays in the thread.
        if self.ports.runs_on_another_computer(&t) {
            self.clear_slot_wait(task_id, false);
            forget_person();
            return Ok(());
        }
        if self.ports.agent_barred(task_id)? {
            self.clear_slot_wait(task_id, false);
            forget_person();
            return Ok(());
        }
        if self.core.in_flight.borrow().contains_key(task_id) {
            // Turn still live: buffer, `on_turn_end` delivers it. A nudge is not a
            // message: against a live turn it is dropped.
            if !opts.continuation && !js_trim(human_message).is_empty() {
                self.buffer_resume(task_id, human_message, opts.comment_ids);
            }
            return Ok(());
        }
        // The ramp first, in "by resources" mode: a resume is a start like a dispatch.
        let ramp_wait = self.in_resources_mode() && self.ramp_held();
        let person = self.resume.person_wrote.borrow().contains(task_id);
        let hold = if ramp_wait { None } else { self.resume_hold(&t, person) };
        let floor_block = hold.as_ref().map(|h| h.reason.clone());
        let kind = hold.as_ref().and_then(|h| h.kind);
        let floor = hold.as_ref().and_then(|h| h.floor.clone());
        let memory_wait = kind == Some("resources") && matches!(floor.as_deref(), Some("memory" | "memory_warmup"));
        let row_reason = if memory_wait { Some(WAITING_MEMORY.to_string()) } else { floor_block.clone() };
        // Gate runs take seats like agents.
        let gate_runs = self.ports.checks_running().and_then(Result::ok).unwrap_or(0);
        let cap_full = (self.local_turns() + gate_runs as usize) as f64 >= self.current_cap();
        let blocked = floor_block.as_deref().is_some_and(|b| !b.is_empty());
        if !(ramp_wait || blocked || cap_full) {
            return self.run_resume_turn(&t, &topic_id, policy, human_message, opts).await;
        }
        // Held by memory, pressure or the local cap for longer than the release
        // window: a free seat elsewhere, from the pushed branch.
        let movable = !ramp_wait && if blocked { matches!(kind, Some("resources" | "pressure")) } else { cap_full };
        if !movable {
            self.forget_hold(task_id);
        } else {
            let now = self.clock();
            let since = *self.resume.held_since.borrow_mut().entry(task_id.to_string()).or_insert(now);
            if self.clock() - since >= self.ports.resume_cloud_pace_release_ms() {
                match self.move_held_resume(&t).await {
                    Ok(None) => return Ok(()),
                    Ok(Some(true)) => {
                        self.forget_hold(task_id);
                        self.clear_slot_wait(task_id, false);
                        forget_person();
                        self.ports.set_held_resume_block(task_id, None);
                        return Ok(());
                    }
                    Ok(Some(false)) => {}
                    Err(error) => self.log_error(&format!("resume overflow of {task_id} failed"), &error),
                }
            }
        }
        // The chip says where the card is, and the reason rides on the row. It is
        // written only when the wait changed or its numbers are a minute old, and
        // the very sentence already on the row is never rewritten.
        let key = hold_key(kind, floor_block.as_deref(), floor.as_deref());
        let last = self.core.held_written.borrow().get(task_id).cloned();
        let queued = t.dispatch_state() == Some(CHIP_QUEUED);
        let row_says = queued && t.dispatch_error() == row_reason.as_deref();
        let same_hold = row_says
            || last.as_ref().is_some_and(|l| self.clock() - l.at < HELD_RESUME_REFRESH_MS && queued && t.dispatch_error() == l.reason.as_deref() && l.key == key);
        let block = kind.map(|kind| json!({ "kind": kind, "reason": row_reason }));
        let written = HeldWrite { at: self.clock(), key: key.clone(), reason: row_reason.clone() };
        if row_says {
            // One frame when the map learns the reason again, after a restart.
            let relearned = !self.ports.resume_held_block(task_id, row_reason.as_deref()) && kind.is_some();
            self.ports.set_held_resume_block(task_id, block);
            if relearned {
                let fresh = self.card_of(task_id).ok().flatten().unwrap_or_else(|| t.clone());
                self.emit(&fresh);
            }
            if last.as_ref().is_none_or(|l| l.reason != row_reason || l.key != key) {
                self.core.held_written.borrow_mut().insert(task_id.to_string(), written);
            }
        } else if !same_hold {
            self.ports.set_held_resume_block(task_id, block);
            if let Ok(card) = self.ports.set_dispatch_state(json!({ "taskId": task_id, "state": CHIP_QUEUED, "error": row_reason })) {
                self.emit(&card);
            }
            self.core.held_written.borrow_mut().insert(task_id.to_string(), written);
        }
        // The warm-up and the memory floor never go in the thread.
        let noted = self.core.waiting_for_slot.borrow().get(task_id) == Some(&key);
        if !ramp_wait && !memory_wait && !noted {
            self.core.waiting_for_slot.borrow_mut().insert(task_id.to_string(), key);
            let content = floor_block.unwrap_or_else(|| {
                format!("In attesa di uno slot: il tetto di concorrenza ({}) è pieno. Riprendo appena si libera. Niente è andato perso.", self.current_cap()) // allow-italian: note on the card
            });
            let mut replaces: Vec<String> = RESUME_WAIT_OPENINGS.iter().map(|s| s.to_string()).collect();
            if let Some(slot) = hold.and_then(|h| h.slot).filter(|s| !s.is_empty() && !RESUME_WAIT_OPENINGS.contains(&s.as_str())) {
                replaces.insert(0, slot);
            }
            let _ = self.ports.add_comment(json!({ "taskId": task_id, "author": "system", "kind": "service", "content": content, "replaces": replaces, "once": true }));
        }
        // One wait per task: a second message is buffered, `on_turn_end` delivers it.
        if self.core.slot_waits.borrow().contains_key(task_id) {
            if !opts.continuation && !js_trim(human_message).is_empty() {
                self.buffer_resume(task_id, human_message, opts.comment_ids);
            }
            return Ok(());
        }
        // Staggered, or every queued resume wakes together to find one seat.
        let stagger = {
            let mut shared = self.core.shared.borrow_mut();
            let n = shared.resume_stagger;
            shared.resume_stagger += 1;
            n
        };
        let delay = RESUME_SLOT_RETRY_MS as u64 + (stagger % 8) * 250;
        let (id, message) = (task_id.to_string(), human_message.to_string());
        let comment_ids = opts.comment_ids.clone();
        // The register tells `reconcile` somebody is still here: it lives as long as the timer.
        let timer = self.set_timeout(delay, move |engine| {
            let fired = engine.core.slot_waits.borrow_mut().shift_remove(&id);
            engine.resume_in_background(id, message, opts);
            drop(fired);
        });
        self.core.slot_waits.borrow_mut().insert(task_id.to_string(), SlotWait { timer, message: human_message.to_string(), comment_ids });
        Ok(())
    }

    /// `None`: a turn started or the card left its topic while the probe awaited,
    /// the resume ends here. `Some(true)`: the card went to another machine.
    ///
    /// BUN DEFECT, reproduced: with dirty work those checks are skipped, so the
    /// hold can be written on a card another resume has just started.
    ///
    /// Within [`HELD_RESUME_REFRESH_MS`] the last reading of the worktree answers
    /// "it stays here". It never answers "it leaves": a seat found with it has the
    /// worktree read again before the card moves.
    async fn move_held_resume(self: &Rc<Self>, t: &Task) -> PortResult<Option<bool>> {
        let task_id = t.id();
        let mut round = None;
        if let Some(live) = self.recent_worktree(t) {
            if live.as_ref().is_some_and(|w| w.dirty != Some(false)) {
                return Ok(Some(false));
            }
            match self.seat_for_held(t, live, &mut round, false)? {
                Some(true) => {}
                stays => return Ok(stays),
            }
        }
        // The worktree stays here: dirty (or unreadable) work keeps the card here.
        let live = match self.ports.live_worktree(task_id) {
            Some(probe) => probe.await?,
            None => None,
        };
        let topic = t.assigned_topic_id().map(str::to_string);
        self.resume.probed.borrow_mut().insert(task_id.to_string(), Probed { at: self.clock(), topic, live: live.clone() });
        if live.as_ref().is_some_and(|w| w.dirty != Some(false)) {
            return Ok(Some(false));
        }
        self.seat_for_held(t, live, &mut round, true)
    }

    /// `None`: the card is no longer the one that was held.
    fn seat_for_held(self: &Rc<Self>, t: &Task, live: Option<LiveWorktree>, round: &mut Option<OverflowRound>, take: bool) -> PortResult<Option<bool>> {
        let settings = self.ports.get_board_settings(t.project_id())?;
        let fresh = self.card_of(t.id())?;
        if self.core.in_flight.borrow().contains_key(t.id()) {
            return Ok(None);
        }
        let Some(fresh) = fresh.filter(|f| f.status() == "in_progress" && f.assigned_topic_id().is_some() && f.assigned_topic_id() == t.assigned_topic_id()) else {
            return Ok(None);
        };
        let round = round.get_or_insert_with(|| OverflowRound { no: self.begin_overflow_round(t.project_id()), moved: 0, by_machine: Default::default() });
        let branch = live.and_then(|w| w.branch);
        Ok(Some(self.seat_elsewhere(&fresh, &settings, round, branch.as_deref(), take)))
    }

    fn recent_worktree(self: &Rc<Self>, t: &Task) -> Option<Option<LiveWorktree>> {
        let probed = self.resume.probed.borrow();
        let last = probed.get(t.id())?;
        let recent = self.clock() - last.at < HELD_RESUME_REFRESH_MS && last.topic.as_deref() == t.assigned_topic_id();
        recent.then(|| last.live.clone())
    }

    /// A resume that waits for this machine to have room.
    pub(crate) fn resume_is_held(&self, task_id: &str) -> bool {
        self.resume.held_since.borrow().contains_key(task_id)
    }

    /// The wait is over, or it is another wait: nothing read during it is kept.
    fn forget_hold(&self, task_id: &str) {
        self.resume.held_since.borrow_mut().remove(task_id);
        self.resume.probed.borrow_mut().remove(task_id);
    }

    /// Minutes of the turn timeout and of the idle wait, as `runTurn` takes them.
    fn turn_limits(self: &Rc<Self>, t: &Task, policy: &Delegation) -> (i64, i64) {
        let setting = |key: &str, fallback: f64| self.ports.get_board_settings(t.project_id()).ok().and_then(|s| s.get(key).and_then(Value::as_f64)).unwrap_or(fallback);
        let mut timeout_min = setting("dispatchTimeoutMin", 20.0);
        if let Delegation::Policy(policy) = policy {
            timeout_min = timeout_min.min(policy.get("maxDurationMinutes").and_then(Value::as_f64).unwrap_or(timeout_min));
        }
        (minutes_ms(timeout_min), minutes_ms(setting("dispatchIdleMin", 5.0)))
    }

    /// The turn under its delegated deadline; a turn that throws is classified.
    async fn guarded_turn(
        self: &Rc<Self>,
        t: &Task,
        session_key: &str,
        deadline_at: Option<i64>,
        what: &str,
        run: impl Future<Output = PortResult<Option<Value>>>,
    ) -> Option<Value> {
        let policy = match self.delegated_policy(t) {
            Delegation::Owner => DelegatedPolicy::NotDelegated,
            Delegation::Invalid => DelegatedPolicy::Invalid,
            Delegation::Policy(_) => DelegatedPolicy::Granted,
        };
        let host = TurnHost { ports: self.ports.clone() };
        let run = async { run.await.map_err(|e| e.message) };
        let out = run_with_delegated_deadline(&host, policy, deadline_at, session_key, run).await;
        let turn_end = match out {
            Ok(turn_end) => turn_end,
            Err(message) => {
                self.log_error(&format!("{what} turn failed for {}", t.id()), &PortError::new(message.clone()));
                Some(self.ports.resume_classify_turn_error(&message))
            }
        };
        // A settled promise still yields once in JS.
        tokio::task::yield_now().await;
        turn_end.filter(|end| !end.is_null())
    }

    /// What follows a turn, if the run is still the card's owner. `false`: it was buried mid turn.
    fn close_turn(self: &Rc<Self>, t: &Task, run_id: u64, session_key: &str, t0: i64, turn_end: Option<&Value>) -> bool {
        let task_id = t.id();
        // Before the guard: the tokens are booked even for a buried run.
        self.book_usage_floor(task_id, session_key, t.model());
        if !self.owns_run(task_id, run_id) {
            return false;
        }
        self.end_live_turn(task_id);
        self.on_turn_end(task_id, Some(self.clock() - t0), turn_end.cloned(), false);
        true
    }

    /// There is a seat: this turn starts and inherits the message of a pending wait.
    async fn run_resume_turn(self: &Rc<Self>, t: &Task, topic_id: &str, policy: Delegation, human_message: &str, opts: ResumeOpts) -> PortResult<()> {
        let task_id = t.id().to_string();
        self.clear_slot_wait(&task_id, true);
        self.forget_hold(&task_id);
        self.resume.person_wrote.borrow_mut().remove(&task_id);
        let session_key = topic_session_key(topic_id);
        let mut deadline_at = None;
        if matches!(policy, Delegation::Policy(_)) {
            match self.begin_delegated(t, "resume", Some(&session_key)) {
                Ok(at) => deadline_at = at,
                Err(error) => {
                    self.log_error(&format!("delegated resume begin failed for task {task_id}"), &error);
                    self.cancel_delegated_task(t, "delegated_begin_not_persisted").await;
                    return Ok(());
                }
            }
        }
        let run_id = self.begin_run(&task_id, &session_key);
        self.core.shared.borrow_mut().last_admission_at = self.clock() as f64;
        let out = self.drive_resume(t, run_id, &session_key, deadline_at, &policy, human_message, opts).await;
        self.end_run(&task_id, run_id);
        out
    }

    #[allow(clippy::too_many_arguments)]
    async fn drive_resume(
        self: &Rc<Self>,
        t: &Task,
        run_id: u64,
        session_key: &str,
        deadline_at: Option<i64>,
        policy: &Delegation,
        human_message: &str,
        opts: ResumeOpts,
    ) -> PortResult<()> {
        let task_id = t.id();
        let card = self.ports.set_dispatch_state(json!({ "taskId": task_id, "state": CHIP_WORKING }))?;
        self.emit(&card);
        let (timeout_ms, idle_ms) = self.turn_limits(t, policy);
        let t0 = self.clock();
        let usage0 = self.anchor_usage(task_id, session_key, t.model());
        self.start_live_turn(t, session_key, t0, usage0, t.model(), false);
        // The nudge goes through the claim on the task, a resume never does.
        let content = if opts.continuation {
            let last_chance = t.get("dispatchAttempts").and_then(Value::as_u64).is_some_and(|n| n >= u64::from(self.attempt_cap(t)));
            self.claimed_nudge(task_id, continue_nudge(task_id, last_chance))
        } else {
            self.build_resume(t, human_message)
        };
        // Lean: the session already carries the envelope of the kickoff.
        let mut options = json!({ "timeoutMs": timeout_ms, "idleMs": idle_ms, "contextMode": "lean" });
        if let (false, Some(map)) = (opts.continuation, options.as_object_mut()) {
            map.insert("dispatchedFor".into(), json!(opts.comment_ids.unwrap_or_default()));
        }
        let run = async { self.ports.run_turn(session_key, &content, options).await };
        let turn_end = self.guarded_turn(t, session_key, deadline_at, "resume", run).await;
        if !self.close_turn(t, run_id, session_key, t0, turn_end.as_ref()) {
            return Ok(());
        }
        if matches!(policy, Delegation::Policy(_)) {
            let after = self.card_of(task_id)?;
            match after.as_ref().map(|a| a.status()) {
                Some(status @ ("review" | "done")) => self.record_delegated(task_id, "completed", None, Some(status)),
                Some("backlog") => {
                    let outcome = turn_end.as_ref().and_then(|e| text(e, "cause").or_else(|| text(e, "end"))).unwrap_or("stopped");
                    self.record_delegated(task_id, "failed", None, Some(outcome));
                }
                _ => {}
            }
        }
        Ok(())
    }

    /// Non lossy restart recovery: adopt the turn still running outside the
    /// server and drive it to its end. No message is injected.
    pub async fn reattach_task(self: &Rc<Self>, task_id: &str) {
        if let Err(error) = self.reattach_pass(task_id).await {
            self.log_error(&format!("reattach of task {task_id} failed"), &error);
        }
    }

    async fn reattach_pass(self: &Rc<Self>, task_id: &str) -> PortResult<()> {
        let found = self.card_of(task_id)?;
        let bound = found.filter(|t| t.status() == "in_progress").and_then(|t| t.assigned_topic_id().map(str::to_string).map(|topic| (t, topic)));
        let Some((t, topic_id)) = bound else {
            self.clear_no_check_reservation(task_id);
            return Ok(());
        };
        let was_reserved = self.no_check_exemption(task_id).is_some();
        let restored = self.restore_no_check_reservation(&t);
        if restored && !was_reserved {
            if let (Some(attempt), Some(gb)) = (self.running_attempt(task_id, &topic_id)?, self.no_check_exemption(task_id)) {
                self.note_no_check_exemption_start(task_id, &attempt, gb);
            }
        }
        let policy = self.delegated_policy(&t);
        if policy == Delegation::Invalid {
            self.cancel_delegated_task(&t, "delegated_authority_invalid").await;
            return Ok(());
        }
        if self.core.in_flight.borrow().contains_key(task_id) {
            return Ok(());
        }
        // No cap here, on purpose: the turn is already running.
        let session_key = topic_session_key(&topic_id);
        let mut deadline_at = None;
        if matches!(policy, Delegation::Policy(_)) {
            match self.begin_delegated(&t, "resume", Some(&session_key)) {
                Ok(at) => deadline_at = at,
                Err(error) => {
                    self.log_error(&format!("delegated reattach begin failed for task {task_id}"), &error);
                    self.cancel_delegated_task(&t, "delegated_begin_not_persisted").await;
                    return Ok(());
                }
            }
        }
        let run_id = self.begin_run(task_id, &session_key);
        let out = self.drive_reattach(&t, &topic_id, run_id, &session_key, deadline_at, &policy).await;
        self.end_run(task_id, run_id);
        out
    }

    /// The id of the attempt still `running` on this topic.
    fn running_attempt(self: &Rc<Self>, task_id: &str, topic_id: &str) -> PortResult<Option<String>> {
        Ok(self
            .ports
            .resume_attempts(task_id)?
            .iter()
            .find(|a| text(a, "state") == Some("running") && text(a, "topicId") == Some(topic_id))
            .and_then(|a| text(a, "id").map(str::to_string)))
    }

    async fn drive_reattach(
        self: &Rc<Self>,
        t: &Task,
        topic_id: &str,
        run_id: u64,
        session_key: &str,
        deadline_at: Option<i64>,
        policy: &Delegation,
    ) -> PortResult<()> {
        let task_id = t.id();
        let card = self.ports.set_dispatch_state(json!({ "taskId": task_id, "state": CHIP_WORKING }))?;
        self.emit(&card);
        let (timeout_ms, idle_ms) = self.turn_limits(t, policy);
        let t0 = self.clock();
        let usage0 = self.anchor_usage(task_id, session_key, t.model());
        self.start_live_turn(t, session_key, t0, usage0, t.model(), true);
        let options = json!({ "timeoutMs": timeout_ms, "idleMs": idle_ms });
        let run = async {
            match self.ports.reattach(session_key, options) {
                Some(turn) => turn.await,
                None => Err(PortError::new("deps.reattach is not a function")),
            }
        };
        let turn_end = self.guarded_turn(t, session_key, deadline_at, "reattach", run).await;
        if !self.close_turn(t, run_id, session_key, t0, turn_end.as_ref()) {
            return Ok(());
        }
        // The launch that opened this attempt died with the old server: nobody else closes it.
        if let Some(open) = self.running_attempt(task_id, topic_id)? {
            let delivered = turn_end.as_ref().is_none_or(|e| text(e, "end") == Some("end_turn"));
            let patch = json!({ "state": if delivered { "delivered" } else { "failed" }, "agentMs": self.clock() - t0 });
            if let Err(error) = self.ports.resume_finish_attempt(&open, patch) {
                self.log_error(&format!("reattach: attempt {open} not closed"), &error);
            }
        }
        Ok(())
    }

    /// A pause closed: its held resumes retry now and its todo cards get a tick.
    pub fn on_project_resumed(self: &Rc<Self>, project_id: &str) {
        if self.resume.disposed.get() {
            return;
        }
        let waiting: Vec<String> = self.core.slot_waits.borrow().keys().cloned().collect();
        for task_id in waiting {
            let Ok(found) = self.card_of(&task_id) else { continue };
            if found.as_ref().map(|t| t.project_id()) != Some(project_id) {
                continue;
            }
            let Some(wait) = self.core.slot_waits.borrow_mut().shift_remove(&task_id) else { continue };
            drop(wait.timer);
            let continuation = js_trim(&wait.message).is_empty();
            self.resume_in_background(task_id, wait.message, ResumeOpts { continuation, comment_ids: wait.comment_ids, from_person: false });
        }
        let (engine, project) = (self.clone(), project_id.to_string());
        start_now(async move { engine.tick(&project).await });
    }

    pub fn dispose_resume(self: &Rc<Self>) {
        self.resume.disposed.set(true);
        self.resume.person_wrote.borrow_mut().clear();
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use crate::fake::{with_engine, Fake};
    use crate::ports_overflow::FakeOverflow;
    use crate::ports_remote::Bridge;
    use crate::ports_tick::FakeMachine;

    /// A card whose resume memory holds, and one node with or without a free seat.
    fn held(dirty: Value, node_online: bool) -> Arc<Fake> {
        let fake = Fake::new();
        let machine = fake.other::<FakeMachine>();
        let mut readings = machine.readings();
        readings.floor = Some(json!({ "reason": "Memoria quasi finita", "kind": "memory", "memoryFirstCardExempt": false })); // allow-italian: fixture
        readings.node = Some(Arc::new(Bridge::new(|name, _| match name {
            "local_machine_id" => json!({ "ok": "mac" }),
            "base_url_of" => json!({ "ok": "http://node" }),
            "origin_url_of" => json!({ "ok": "git@github.com:o/r.git" }),
            "ensure_branch_on_origin" => json!({ "ok": { "ok": true } }),
            _ => json!({ "ok": Value::Null }),
        })));
        readings.machines = Some(vec![json!({ "id": "pc", "name": "PC", "kind": "node", "online": node_online, "slots": 1 })]);
        drop(readings);
        fake.other::<FakeOverflow>().knobs().eligible = true;
        fake.state().script = json!({ "liveWorktree": { "a": { "dirty": dirty, "branch": "topics/a" } } });
        fake.add_card("a", "p", json!({ "status": "in_progress", "assignedTopicId": "topic-a" }));
        fake
    }

    /// Every reading of the worktree is four `git` processes in the real host.
    fn readings_of_the_worktree(fake: &Fake) -> usize {
        fake.state().calls.iter().filter(|c| c[0] == "liveWorktree").count()
    }

    /// The card's own retry, every five seconds, for `seconds` of its clock.
    async fn retry_for(engine: &Rc<Engine>, fake: &Fake, seconds: i64) {
        for _ in 0..seconds * 1000 / RESUME_SLOT_RETRY_MS {
            engine.resume("a", "", ResumeOpts { continuation: true, ..Default::default() }).await;
            // The origin and the branch are looked up in tasks of their own.
            tokio::time::sleep(Duration::from_millis(5)).await;
            fake.advance(RESUME_SLOT_RETRY_MS);
        }
    }

    /// Past the release window, where a held resume starts to look elsewhere.
    async fn wait_for_the_release(engine: &Rc<Engine>, fake: &Fake) {
        retry_for(engine, fake, 5).await;
        assert_eq!(readings_of_the_worktree(fake), 0, "inside the window nothing is read");
        fake.advance(10 * 60_000);
    }

    #[test]
    fn a_held_card_with_unsaved_work_reads_its_worktree_once_a_minute() {
        for dirty in [json!(true), Value::Null] {
            with_engine(held(dirty, true), |engine, fake| async move {
                wait_for_the_release(&engine, &fake).await;
                retry_for(&engine, &fake, 60).await;
                assert_eq!(readings_of_the_worktree(&fake), 1, "twelve retries in one minute");
                retry_for(&engine, &fake, 60).await;
                assert_eq!(readings_of_the_worktree(&fake), 2);
                assert!(fake.card("a")["machineId"].is_null());
            });
        }
    }

    #[test]
    fn a_clean_card_with_no_seat_elsewhere_reads_its_worktree_once_a_minute() {
        with_engine(held(json!(false), false), |engine, fake| async move {
            wait_for_the_release(&engine, &fake).await;
            retry_for(&engine, &fake, 60).await;
            assert_eq!(readings_of_the_worktree(&fake), 1, "twelve retries in one minute");
            assert!(fake.card("a")["machineId"].is_null());
        });
    }

    #[test]
    fn a_held_resume_asks_origin_for_its_branch_once_a_minute_across_the_ticks() {
        let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let fake = held(json!(false), false);
        let count = asked.clone();
        fake.other::<FakeMachine>().readings().node = Some(Arc::new(Bridge::new(move |name, _| match name {
            "local_machine_id" => json!({ "ok": "mac" }),
            "base_url_of" => json!({ "ok": "http://node" }),
            "origin_url_of" => json!({ "ok": "git@github.com:o/r.git" }),
            "ensure_branch_on_origin" => {
                count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                json!({ "ok": { "ok": true } })
            }
            _ => json!({ "ok": Value::Null }),
        })));
        with_engine(fake, |engine, fake| async move {
            wait_for_the_release(&engine, &fake).await;
            for round in 1..=6 {
                retry_for(&engine, &fake, 10).await;
                engine.prune_overflow_clocks("p", round);
            }
        });
        assert_eq!(asked.load(std::sync::atomic::Ordering::SeqCst), 1, "six ticks in one minute");
    }

    #[test]
    fn a_seat_that_frees_is_taken_at_the_next_retry_after_a_new_reading() {
        with_engine(held(json!(false), false), |engine, fake| async move {
            wait_for_the_release(&engine, &fake).await;
            retry_for(&engine, &fake, 15).await;
            assert_eq!(readings_of_the_worktree(&fake), 1);
            // Somebody writes in the folder, then the seat frees: the old reading must not send the card away.
            fake.state().script["liveWorktree"]["a"]["dirty"] = json!(true);
            fake.other::<FakeMachine>().readings().machines = Some(vec![json!({ "id": "pc", "name": "PC", "kind": "node", "online": true, "slots": 1 })]);
            retry_for(&engine, &fake, 5).await;
            assert_eq!(readings_of_the_worktree(&fake), 2);
            assert!(fake.card("a")["machineId"].is_null(), "dirty work keeps it here");

            fake.state().script["liveWorktree"]["a"]["dirty"] = json!(false);
            fake.advance(HELD_RESUME_REFRESH_MS);
            // The branch is looked for on origin again first.
            retry_for(&engine, &fake, 10).await;
            assert_eq!(fake.card("a")["machineId"], "pc");
        });
    }
}
