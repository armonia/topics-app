//! `task-dispatcher-reconcile.ts`: the pass that brings reality and the board
//! back together, at boot and at every poll.

use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::path::PathBuf;
use std::rc::Rc;

use indexmap::IndexSet;
use serde_json::{json, Value};
use tokio::sync::watch;

use crate::api::{Task, Wait};
use crate::core::parse_iso;
use crate::engine::{Engine, Handle};
use crate::ports::PortResult;
use crate::ports_reconcile::StuckCallbacks;
use crate::remote::{AfterRestart, SweepVerdict};
use crate::resume::{start_now, topic_session_key};
use crate::state::RECONCILE_GRACE_MS;
use crate::support::{is_mirror_card, rotate_from, BOOT_QUEUED_NOTE, CHIP_QUEUED, CHIP_WORKING, DISPATCH_OFF_NOTE, LIVENESS_DEAD_SWEEPS, NO_LIVE_TURN_NOTE, OPEN_QUESTION_NOTE, OPEN_QUESTION_OPENINGS, RECOVERABLE_DISPATCH_STATES, REJECTION_RESUME_NOTE};
use crate::types::{text, ResumeOpts, TaskExt};

/// The stuck-card sweep reads every open card: once in a while is enough.
const STUCK_SWEEP_EVERY_MS: i64 = 5 * 60_000;
/// `DEAD_SESSION_NOTE` of `lib/dead-run-note.ts`: the opening and the slot of the note.
const DEAD_SESSION_NOTE: &str = "La sessione dell'agent è morta"; // allow-italian: note on the card

#[derive(Default)]
pub struct ReconcileState {
    /// The pass in flight: closed when it ends.
    running: RefCell<Option<watch::Receiver<()>>>,
    last_stuck_sweep_at: Cell<i64>,
}

/// Clears the register when the pass ends, also if it panics.
struct Running(Rc<Engine>);

impl Drop for Running {
    fn drop(&mut self) {
        self.0.reconcile.running.borrow_mut().take();
    }
}

/// What the recovery did, for the one line of the boot.
#[derive(Default)]
struct Recovered {
    direct_in: u32,
    from_scratch: u32,
    on_node: u32,
    node_silent: u32,
    queued: u32,
    stranded: u32,
    fan_out: u32,
    held_off: u32,
    parked: u32,
}

impl Recovered {
    fn line(&self) -> Option<String> {
        let Recovered { direct_in, from_scratch, on_node, node_silent, queued, stranded, fan_out, held_off, parked } = self;
        let total = direct_in + from_scratch + on_node + node_silent + parked + queued + stranded + fan_out + held_off;
        (total > 0).then(|| {
            format!(
                "riavvio: {} riprese ({direct_in} in diretta, {from_scratch} da capo, {on_node} sul nodo), {node_silent} su un nodo muto, {parked} in attesa di un posto, {queued} rimesse in coda, {held_off} trattenute a dispatch spento, {fan_out} fan-out chiusi, {stranded} non recuperabili", // allow-italian: operator log line
                direct_in + from_scratch + on_node
            )
        })
    }
}

impl Handle {
    /// The boot step of `emptyRunBlocks.persistTo` (`server/boot/dispatcher.ts`):
    /// call it before the first reconcile, with `empty-run-blocks.json` in the state directory.
    pub fn persist_empty_run_blocks(&self, file: PathBuf) {
        self.call(move |e| e.remote_lane().empty_run_blocks.borrow_mut().persist_to(file));
    }
}

impl Engine {
    /// `boot` = `reason: "boot"`; one pass at a time, a second call waits for it.
    pub async fn reconcile(self: &Rc<Self>, boot: bool) {
        let running = self.reconcile.running.borrow().clone();
        if let Some(mut pass) = running {
            let _ = pass.changed().await;
            return;
        }
        let (done, pass) = watch::channel(());
        *self.reconcile.running.borrow_mut() = Some(pass);
        let register = Running(self.clone());
        if let Err(error) = self.reconcile_pass(boot).await {
            let what = if boot { "boot reconcile failed" } else { "poll reconcile failed" };
            self.log_error(what, &error);
        }
        drop(register);
        drop(done);
    }

    fn emit_state(self: &Rc<Self>, task_id: &str, state: Option<&str>) -> PortResult<()> {
        let card = self.ports.set_dispatch_state(json!({ "taskId": task_id, "state": state }))?;
        self.emit(&card);
        Ok(())
    }

    /// The note of an interrupted card: the claim on the task keeps it to one.
    fn note_interrupted(self: &Rc<Self>, task_id: &str, note: &str) {
        let _ = self.ports.claim_interruption(json!({ "taskId": task_id, "note": note }));
    }

    /// A note that comes back while the card stays as it is: one row in its slot.
    fn note_in_slot(self: &Rc<Self>, task_id: &str, note: &str, slot: Value) {
        let _ = self.ports.claim_interruption(json!({ "taskId": task_id, "note": note, "slot": slot }));
    }

    fn list_status(self: &Rc<Self>, status: &str) -> PortResult<Vec<Task>> {
        self.ports.list(json!({ "scope": "all", "status": status }))
    }

    fn auto_dispatch(self: &Rc<Self>, project_id: &str) -> bool {
        self.ports.get_board_settings(project_id).is_ok_and(|s| s.get("autoDispatch").and_then(Value::as_bool) == Some(true))
    }

    /// A live turn, a queued resume, a retry or a grace window owns the card.
    fn is_ours(self: &Rc<Self>, task_id: &str) -> bool {
        self.core.in_flight.borrow().contains_key(task_id)
            || self.core.slot_waits.borrow().contains_key(task_id)
            || self.core.retry_waits.borrow().contains_key(task_id)
            || self.core.grace_timers.borrow().contains_key(task_id)
    }

    /// Closes a run whose agent process is gone and hands the card to the normal
    /// end of turn. The slot is released first.
    fn bury_dead_run(self: &Rc<Self>, task_id: &str, run_id: u64) -> PortResult<()> {
        if !self.owns_run(task_id, run_id) {
            return Ok(());
        }
        let Some(slot) = self.core.in_flight.borrow_mut().shift_remove(task_id) else { return Ok(()) };
        // A remote run has no process, no session and no live turn to account for.
        if let Some(node) = &slot.node {
            self.remote_lane().bury_run(task_id, node);
            return Ok(());
        }
        self.card_weight_finish(task_id);
        {
            let mut shared = self.core.shared.borrow_mut();
            if shared.memory_seat_task_id.as_deref() == Some(task_id) {
                shared.memory_seat_task_id = None;
            }
        }
        self.clear_no_check_reservation(task_id);
        self.notify_memory_queue();
        let live = self.core.live_turns.borrow().get(task_id).map(|l| (l.turn_started_at, l.model.clone()));
        self.end_live_turn(task_id);
        // The tokens are always written, even with no live turn in hand.
        self.book_usage_floor(task_id, &slot.session_key, live.as_ref().and_then(|l| l.1.as_deref()));
        self.log(&format!("liveness: sessione {} morta con il turno ancora aperto → recupero il task {task_id}", slot.session_key)); // allow-italian: operator log line
        // Only a card still at work is told it will be resumed.
        let found = self.ports.get(task_id, None)?;
        if found.as_ref().and_then(|f| f.get("task")).map(|t| t.status()) == Some("in_progress") {
            let content = format!("{DEAD_SESSION_NOTE} mentre il turno era ancora aperto (il processo non c'è più): riprendo il task invece di lasciarlo fermo su 'lavora'."); // allow-italian: note on the card
            let _ = self.ports.add_comment(json!({ "taskId": task_id, "author": "system", "kind": "service", "replaces": DEAD_SESSION_NOTE, "content": content }));
        }
        let turn_ms = live.map_or(0, |(started, _)| self.clock() - started);
        self.on_turn_end(task_id, Some(turn_ms), Some(json!({ "end": "error", "cause": "process-died" })), false);
        Ok(())
    }

    /// The liveness net: two sweeps in a row, past a grace from the run's birth,
    /// and only on the death of the process. Returns the cards just buried.
    fn sweep_dead_turns(self: &Rc<Self>) -> PortResult<HashSet<String>> {
        let now = self.clock();
        let lane = self.remote_lane();
        let slots: Vec<_> = self.core.in_flight.borrow().iter().map(|(id, slot)| (id.clone(), slot.clone())).collect();
        let mut doomed: Vec<(String, u64)> = Vec::new();
        for (task_id, slot) in slots {
            // A remote slot is judged by its own lane, never by the local probe.
            match lane.sweep_verdict(&slot.session_key, slot.node.as_ref()) {
                SweepVerdict::Local => {}
                verdict => {
                    if verdict == SweepVerdict::Bury {
                        doomed.push((task_id, slot.run_id));
                    }
                    continue;
                }
            }
            if slot.session_key.is_empty() || now - slot.session_at < self.core.liveness_grace_ms {
                continue;
            }
            // No probe wired: the net is off. A host that cannot tell never buries.
            let Some(alive) = self.ports.is_turn_alive(&slot.session_key) else { continue };
            let dead_sweeps = match self.core.in_flight.borrow_mut().get_mut(&task_id).filter(|s| s.run_id == slot.run_id) {
                Some(current) => {
                    current.dead_sweeps = if alive == Some(false) { current.dead_sweeps + 1 } else { 0 };
                    current.dead_sweeps
                }
                None => continue,
            };
            if dead_sweeps >= LIVENESS_DEAD_SWEEPS {
                doomed.push((task_id, slot.run_id));
            }
        }
        let mut buried = HashSet::new();
        for (task_id, run_id) in doomed {
            self.bury_dead_run(&task_id, run_id)?;
            buried.insert(task_id);
        }
        Ok(buried)
    }

    async fn reconcile_pass(self: &Rc<Self>, boot: bool) -> PortResult<()> {
        self.release_inactive_no_check_reservations();
        // The notes must not tell of a restart that never happened.
        let why = if boot {
            "Il server e' ripartito mentre questa card lavorava" // allow-italian: note on the card
        } else {
            "Questa card risulta al lavoro ma non ha nessun turno vivo (turno riciclato o finito senza consegna)" // allow-italian: note on the card
        };
        // The remote runs are polled before the sweep, and only on the primary.
        self.keep_work();
        if self.ports.is_active() {
            self.remote_lane().poll().await;
        }
        let just_buried = self.sweep_dead_turns()?;
        self.poll_command_waits();
        // 1) Orphaned in-progress cards: mid-dispatch on the row, no live launch here.
        let mut running = self.list_status("in_progress").unwrap_or_else(|error| {
            self.log_error("reconcile list failed", &error);
            Vec::new()
        });
        if !self.ports.is_active() {
            running.retain(|t| is_mirror_card(Some(t)));
        }
        running.retain(|t| !self.ports.runs_on_another_computer(t));
        let mut recovered = Recovered::default();
        // A delivery being gated with no turn open is no orphan.
        running.retain(|t| !self.ports.delivery_in_flight(t.id()));
        for t in &running {
            self.recover_orphan(t, boot, why, &just_buried, &mut recovered).await?;
        }
        if let Some(line) = recovered.line() {
            self.log(&line);
        }
        self.sweep_board(boot);
        // The switch is global: with it off nothing ticks, so no round can clear a stale hold record.
        if !self.ports.get_global_auto_dispatch().unwrap_or(false) {
            let held: Vec<String> = self.core.memory_held_cards.borrow().keys().cloned().collect();
            for id in held {
                self.forget_overflow_clock(&id);
            }
            return Ok(());
        }
        self.sweep_parked();
        // 2) Fill free seats on every board that has queued todos.
        let boards: IndexSet<String> = match self.ports.boards_with_queued_todos() {
            Ok(boards) => boards.into_iter().collect(),
            Err(error) => {
                self.log_error("reconcile todo list failed", &error);
                IndexSet::new()
            }
        };
        self.prune_overflow_clocks_outside(&boards.iter().cloned().collect());
        // In turn, never always in the same order: the cap is global.
        let cursor = self.core.shared.borrow().board_cursor;
        let ordered = rotate_from(&boards.into_iter().collect::<Vec<_>>(), cursor as i64);
        if ordered.len() > 1 {
            self.core.shared.borrow_mut().board_cursor = (cursor + 1) % ordered.len();
        }
        for project_id in ordered {
            self.tick(&project_id).await;
        }
        Ok(())
    }

    /// One `in_progress` row with no turn of ours: adopt it, resume it, hold it or queue it.
    async fn recover_orphan(self: &Rc<Self>, t: &Task, boot: bool, why: &str, just_buried: &HashSet<String>, recovered: &mut Recovered) -> PortResult<()> {
        let task_id = t.id();
        if self.core.in_flight.borrow().contains_key(task_id) {
            return Ok(());
        }
        // A person's card: in progress with no turn is exactly how it must stay.
        if self.held_by_a_person(task_id) {
            return Ok(());
        }
        if !boot {
            let ended_at = self.core.recently_ended.borrow().get(task_id).copied();
            if let Some(ended_at) = ended_at {
                if self.clock() - ended_at < RECONCILE_GRACE_MS {
                    return Ok(());
                }
                self.core.recently_ended.borrow_mut().shift_remove(task_id);
            }
        }
        // A live slot wait, a scheduled retry or a command's wake has no turn
        // either. These registers are empty after a restart: then the card is an
        // orphan for real.
        if self.core.slot_waits.borrow().contains_key(task_id)
            || self.core.retry_waits.borrow().contains_key(task_id)
            || self.core.command_waits.borrow().contains_key(task_id)
            || just_buried.contains(task_id)
        {
            return Ok(());
        }
        // A card that names a node is never resumed here.
        if let Some(after) = self.remote_lane().queue_after_restart(t).await {
            match after {
                AfterRestart::Requeued => recovered.queued += 1,
                AfterRestart::Reattached => recovered.on_node += 1,
                AfterRestart::Waiting if boot => recovered.node_silent += 1,
                AfterRestart::Waiting | AfterRestart::LeftAlone => {}
            }
            return Ok(());
        }
        let state = t.dispatch_state();
        // A declared wait that never reached `todo`: put it back where the timer finds it.
        if state == Some("waiting") {
            let wait = Wait { reason: "attesa dichiarata rimasta in corso".into(), by_machine: true, ..Default::default() }; // allow-italian: wait reason on the card
            match self.defer_wait(task_id, wait) {
                Ok(_) => recovered.queued += 1,
                Err(error) => self.log_error(&format!("reconcile: attesa di {task_id} non rinviata"), &error), // allow-italian: operator log line
            }
            return Ok(());
        }
        // Only what the dispatcher had in hand: a card a person dragged here is left be.
        if !state.is_some_and(|s| RECOVERABLE_DISPATCH_STATES.contains(&s)) {
            self.clear_no_check_reservation(task_id);
            let chip = state.filter(|s| !s.is_empty()).map_or_else(|| "nessun chip".to_string(), |s| format!("«{s}»")); // allow-italian: note on the card
            let note = format!("{why}, ma il suo stato ({chip}) non e' fra quelli che il recupero riprende: nessun turno ripartira' da solo. Per rimetterla in moto riportala in Todo, oppure chiudila."); // allow-italian: note on the card
            if let Ok(Some(said)) = self.ports.note_stranded(json!({ "taskId": task_id, "note": note })) {
                if !matches!(said, Value::Null | Value::Bool(false)) {
                    recovered.stranded += 1;
                }
            }
            return Ok(());
        }
        // An orphaned fan-out has N sessions: recognised by running rows on OTHER
        // topics (a single launch keeps one history row on its own).
        let topic_id = t.assigned_topic_id();
        let (mut attempts, mut siblings) = (0usize, 0usize);
        if let Ok(rows) = self.ports.resume_attempts(task_id) {
            let open: Vec<&Value> = rows.iter().filter(|a| text(a, "state") == Some("running")).collect();
            attempts = open.len();
            siblings = open.iter().filter(|a| topic_id.is_none() || a.get("topicId").and_then(Value::as_str) != topic_id).count();
        }
        if siblings > 0 {
            let worked = if attempts == 1 { "tentativo del fan-out lavorava" } else { "tentativi del fan-out lavoravano" }; // allow-italian: note on the card
            let note = format!("Il server è ripartito mentre {attempts} {worked}: i turni sono morti col processo, ma i worktree no. Chiudo il giro con quello che avevano committato."); // allow-italian: note on the card
            self.note_interrupted(task_id, &note);
            recovered.fan_out += 1;
            let (engine, id) = (self.clone(), task_id.to_string());
            start_now(async move { engine.recover_orphaned_fan_out(&id).await });
            return Ok(());
        }
        // Topic, binding and conversation survived in the store: resume in place,
        // no attempt consumed. A `starting` orphan may have died before the
        // kickoff reached the agent: it is claimed again.
        let auto_on = self.auto_dispatch(t.project_id());
        if let Some(topic_id) = topic_id.filter(|_| state == Some(CHIP_WORKING) || state == Some(CHIP_QUEUED)) {
            let alive = self.ports.topic_present(topic_id).or_else(|| self.ports.topic_exists(topic_id)).unwrap_or(true);
            if alive && !auto_on {
                // Held, not lost: binding and worktree stay. Said once per hold.
                if !self.core.held_off_noted.borrow().contains(task_id) {
                    self.core.held_off_noted.borrow_mut().insert(task_id.to_string());
                    self.note_in_slot(task_id, DISPATCH_OFF_NOTE, DISPATCH_OFF_NOTE.into());
                    if state != Some(CHIP_QUEUED) {
                        let _ = self.emit_state(task_id, Some(CHIP_QUEUED));
                    }
                    recovered.held_off += 1;
                }
                return Ok(());
            }
            if alive {
                self.resume_orphan(t, topic_id, boot, recovered).await;
                return Ok(());
            }
        }
        // No session to resume: back in the queue, the interrupted attempt given back.
        let note = if state == Some(CHIP_QUEUED) {
            "Il server è ripartito mentre il task aspettava uno slot libero e la sua sessione non c'è più: lo rimetto in coda (il riavvio non consuma un tentativo)." // allow-italian: note on the card
        } else {
            "Il server è ripartito mentre l'agent lavorava: task rimesso in coda (il riavvio non consuma un tentativo)." // allow-italian: note on the card
        };
        let back = self.ports.claim_interruption(json!({ "taskId": task_id, "note": note })).and_then(|_| {
            self.release_and_emit(json!({ "taskId": task_id, "requeue": true, "rollbackAttempt": true }), true)?;
            // A board that never dispatches would keep the `queued` chip forever.
            if !auto_on {
                self.emit_state(task_id, None)?;
            }
            Ok(())
        });
        match back {
            Ok(()) => recovered.queued += 1,
            Err(error) => self.log_error(&format!("reconcile release failed for {task_id}"), &error),
        }
        Ok(())
    }

    /// The session is there: adopt its turn, or go on with it.
    async fn resume_orphan(self: &Rc<Self>, t: &Task, topic_id: &str, boot: bool, recovered: &mut Recovered) {
        let task_id = t.id().to_string();
        let session_key = topic_session_key(topic_id);
        let mut live = false;
        if self.ports.resume_has_reattach() {
            if let Some(probe) = self.ports.has_live_session(&session_key) {
                live = probe.await.unwrap_or(false);
            }
        }
        // The probe awaited: a comment or a retry may have resumed the card meanwhile.
        if self.core.in_flight.borrow().contains_key(&task_id) || self.core.slot_waits.borrow().contains_key(&task_id) {
            return;
        }
        if live {
            self.note_interrupted(&task_id, "Riavvio del server: ripreso in diretta, nessun tentativo consumato."); // allow-italian: note on the card
            recovered.direct_in += 1;
            let engine = self.clone();
            start_now(async move { engine.reattach_task(&task_id).await });
            return;
        }
        // Owed a command's wake: the command survived, its wake starts the card again.
        if self.await_command_wake(t, true) {
            return;
        }
        // A person's rejection is not an interrupted turn: its words go, not the nudge.
        let rejection = self
            .ports
            .pending_reopen(json!({ "taskId": task_id }))
            .ok()
            .flatten()
            .filter(|r| !r.is_null());
        // Cut on an open question: the card waits for its person.
        // An answer given on the card is news too: the turn that waited for a slot to bring it died with the process.
        if rejection.is_none() && self.ports.owed_answers(&task_id).is_none() && self.ports.has_open_question(&session_key) {
            self.note_in_slot(&task_id, OPEN_QUESTION_NOTE, json!(OPEN_QUESTION_OPENINGS));
            return;
        }
        let queued = t.dispatch_state() == Some(CHIP_QUEUED);
        let note = if rejection.is_some() {
            REJECTION_RESUME_NOTE.to_string()
        } else if boot && queued {
            format!("{BOOT_QUEUED_NOTE}: riprendo la stessa sessione appena c'è posto, nessun tentativo consumato.") // allow-italian: note on the card
        } else if boot {
            "Server ripartito a metà turno: riprendo la stessa sessione, nessun tentativo consumato.".to_string() // allow-italian: note on the card
        } else {
            NO_LIVE_TURN_NOTE.to_string()
        };
        // One row per card for each note a waiting card gets again and again.
        // The mid-turn one stays a row per cut: it reports a turn that ran.
        let slot = if rejection.is_none() && boot && queued {
            Some(BOOT_QUEUED_NOTE)
        } else if rejection.is_some() {
            Some(REJECTION_RESUME_NOTE)
        } else {
            (!boot).then_some(NO_LIVE_TURN_NOTE)
        };
        let mut claim = json!({ "taskId": task_id, "note": note });
        if let (Some(slot), Some(map)) = (slot, claim.as_object_mut()) {
            map.insert("slot".into(), slot.into());
        }
        let _ = self.ports.claim_interruption(claim);
        self.clear_no_check_reservation(&task_id);
        match rejection {
            Some(rejection) => {
                let message = rejection.get("text").and_then(Value::as_str).unwrap_or("").to_string();
                let comment_ids = rejection.get("commentIds").and_then(Value::as_array).map(|ids| ids.iter().filter_map(Value::as_str).map(str::to_string).collect());
                self.resume_in_background(task_id.clone(), message, ResumeOpts { continuation: false, comment_ids, from_person: false });
            }
            None => self.resume_in_background(task_id.clone(), String::new(), ResumeOpts { continuation: true, ..Default::default() }),
        }
        // Counted by what happened: the two registers already say which.
        if self.core.in_flight.borrow().contains_key(&task_id) {
            recovered.from_scratch += 1;
        } else if self.core.slot_waits.borrow().contains_key(&task_id) {
            recovered.parked += 1;
        }
    }

    /// The sweeps that run whatever the global switch says.
    fn sweep_board(self: &Rc<Self>, boot: bool) {
        // The `queued` chip left on a backlog card promises a start that never comes.
        // Asked by chip: every beat read the whole backlog, two hundred cards, to find none.
        match self.ports.list(json!({ "scope": "all", "status": "backlog", "dispatchState": CHIP_QUEUED })) {
            Ok(cards) => {
                for t in cards.iter().filter(|t| t.dispatch_state() == Some(CHIP_QUEUED)) {
                    let busy = self.core.in_flight.borrow().contains_key(t.id()) || self.core.grace_timers.borrow().contains_key(t.id());
                    if !busy {
                        let _ = self.emit_state(t.id(), None);
                    }
                }
            }
            Err(error) => self.log_error("sweep del chip in coda in backlog fallito", &error), // allow-italian: operator log line
        }
        // The active chip left on a review card: no resume will look at it again.
        if boot {
            match self.list_status("review") {
                Ok(cards) => cards.iter().for_each(|t| self.settle_stranded_review_chip(t)),
                Err(error) => self.log_error("sweep of the active chip on review cards failed", &error),
            }
        }
        // A card nobody owns: the coordinator's event.
        match self.ports.sweep_unowned_backlog() {
            Ok(cards) => cards.iter().for_each(|t| self.announce_unowned(t)),
            Err(error) => self.log_error("avviso card senza padrone fallito", &error), // allow-italian: operator log line
        }
    }

    fn announce_unowned(self: &Rc<Self>, t: &Task) {
        let now = self.clock();
        let updated = t.get("updatedAt").and_then(Value::as_str).and_then(parse_iso);
        // `Date.parse` of an unreadable time is NaN, written as null.
        let waited = updated.map(|at| (now - at).max(0) / 60_000);
        let waited_text = waited.map_or_else(|| "NaN".to_string(), |m| m.to_string());
        self.log(&format!("card senza padrone in backlog da {waited_text} min: {}", t.id())); // allow-italian: operator log line
        let title = text(t, "text").unwrap_or("Task");
        let created_by = t.get("createdBy").cloned().unwrap_or(Value::Null);
        self.ports.broadcast(json!({ "type": "task:unowned", "projectId": t.project_id(), "taskId": t.id(), "taskTitle": title, "createdBy": created_by, "waitedMinutes": waited }));
        let mut entry = json!({
            "category": "board", "level": "warn", "title": "card senza padrone in backlog", // allow-italian: activity log title
            "detail": format!("{title} ({waited_text} min)"),
            "entityType": "task", "entityId": t.id(),
            "metadata": { "projectId": t.project_id(), "createdBy": created_by, "waitedMinutes": waited },
        });
        if let (false, Some(map)) = (created_by.is_null(), entry.as_object_mut()) {
            map.insert("actor".into(), created_by);
        }
        self.ports.record_activity(entry);
    }

    /// The sweeps that move parked cards, only with the global switch on.
    fn sweep_parked(self: &Rc<Self>) {
        let on = |project_id: &str| self.auto_dispatch(project_id);
        let announce = |cards: PortResult<Vec<Value>>, say: &dyn Fn(&str) -> String, failed: &str| match cards {
            Ok(cards) => {
                for t in cards {
                    self.log(&say(t.id()));
                    self.emit(&t);
                }
            }
            Err(error) => self.log_error(failed, &error),
        };
        announce(
            self.ports.sweep_parked_children(Some("dispatcher"), &on),
            &|id| format!("checklist ferma: alzata la domanda su {id}"), // allow-italian: operator log line
            "sweep delle checklist ferme fallito", // allow-italian: operator log line
        );
        // A series of waits past its cap, never a card that is ours.
        announce(
            self.ports.sweep_waited_out(&on, &|id| self.is_ours(id)),
            &|id| format!("serie di attese oltre il tetto: {id} parcheggiata"), // allow-italian: operator log line
            "sweep delle serie di attese fallito", // allow-italian: operator log line
        );
        announce(
            self.ports.sweep_machine_waited_out(&on),
            &|id| format!("card fermata dalla macchina rimessa in coda: {id}"), // allow-italian: operator log line
            "rientro delle card fermate dalla macchina fallito", // allow-italian: operator log line
        );
        self.sweep_stuck();
        self.heal_chain();
        announce(
            self.ports.sweep_unresolved_project_parked(&|project_id| on(project_id) && self.ports.resolve_project(project_id).is_some()),
            &|id| format!("cartella del progetto di nuovo trovata: {id} rimessa in coda"), // allow-italian: operator log line
            "rientro delle card senza cartella fallito", // allow-italian: operator log line
        );
    }

    /// No card stays still without a reason, and a freed one queues by itself.
    fn heal_chain(self: &Rc<Self>) {
        // A delivery being measured has no turn, and is not still.
        let measuring = self.remote_lane().measuring_ids();
        let healed = match self.ports.chain_heal(&|id| self.is_ours(id) || measuring.iter().any(|m| m == id)) {
            Ok(healed) => healed,
            Err(error) => return self.log_error("dependency chain heal failed", &error),
        };
        let list = |key: &str| healed.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
        list("changed").iter().for_each(|t| self.emit(t));
        for card in list("enterTodo") {
            let (Some(project), Some(id)) = (text(&card, "projectId"), text(&card, "id")) else { continue };
            if self.auto_dispatch(project) {
                self.log(&format!("dependency chain: {id} enters the queue"));
                self.on_enter_todo(project, id);
            }
        }
    }

    /// A card stuck for an hour with no reason gets one note, and leaves a machine that does not answer.
    fn sweep_stuck(self: &Rc<Self>) {
        let now = self.clock();
        if now - self.reconcile.last_stuck_sweep_at.get() < STUCK_SWEEP_EVERY_MS {
            return;
        }
        self.reconcile.last_stuck_sweep_at.set(now);
        let spoke = self.ports.overflow_machines().unwrap_or_else(|| Ok(Vec::new())).and_then(|machines| {
            let callbacks = StuckCallbacks {
                busy: &|id| self.is_ours(id),
                load_of: &|machine| self.ports.count_on_machine(machine).unwrap_or(0),
                requeue: &|id, skip, note| self.requeue_stuck(id, skip, note),
            };
            self.ports.reconcile_sweep_stuck_cards(json!({ "nowMs": now, "machines": machines }), callbacks)
        });
        match spoke {
            Ok(spoke) => {
                for s in spoke {
                    let requeued = s.get("requeued").and_then(Value::as_bool) == Some(true);
                    self.log(&format!("stuck card {}: {}", s.id(), if requeued { "requeued" } else { "reason written" }));
                }
            }
            Err(error) => self.log_error("stuck-card sweep failed", &error),
        }
    }

    fn requeue_stuck(self: &Rc<Self>, task_id: &str, skip_machine_id: Option<&str>, note: &str) -> bool {
        if self.release_and_emit(json!({ "taskId": task_id, "requeue": true, "rollbackAttempt": true }), true).is_err() {
            return false;
        }
        let mut patch = json!({ "machineId": null });
        if let (Some(machine_id), Some(map)) = (skip_machine_id, patch.as_object_mut()) {
            let until = topics_server_core::js::iso_time(self.clock() + self.ports.reconcile_stuck_skip_ms());
            map.insert("overflowSkip".into(), json!({ "machineId": machine_id, "until": until }));
        }
        match self.ports.update(json!({ "taskId": task_id, "actor": "agent", "by": "dispatcher", "patch": patch })) {
            Ok(card) => self.emit(&card),
            Err(error) => self.log_error(&format!("stuck card {task_id} kept its fixed machine"), &error),
        }
        // The requeue stands without its line.
        let _ = self.ports.add_comment(json!({ "taskId": task_id, "author": "system", "kind": "service", "content": note }));
        true
    }
}
