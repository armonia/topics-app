//! A delivery planted from another machine gets its bar too: measured on a
//! throwaway checkout of the planted branch, then offered to the automatic land.
//!
//! A few checkouts at a time, whichever card they are for. A card waiting for its
//! place is queued, not measuring; a second request for it joins the first. Every
//! exit that leaves the card without a verdict says why, in the log and on it.

use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use super::slots::{Slot, Slots};
use super::text::head;

#[path = "node_delivery_meter_ci.rs"]
mod ci;

use ci::{left, First, NAP};
pub use ci::{CiFirst, DeliveryCi, CI_WAIT_POLL};

/// A throwaway checkout on the planted branch.
pub trait NodeDeliveryCheckout: Send + Sync {
    fn cwd(&self) -> String;
    /// The commit it is on RIGHT NOW: the realign moves it.
    fn head(&self) -> Option<String>;
    /// Moves this same checkout onto another commit. `None`: it cannot; `Some(false)`: it failed
    /// and stays where it was.
    fn reattach(&self, commit: &str) -> Option<bool>;
    fn release(&self);
}

/// Where a leg measures: folder and commit.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MeasuredAt {
    pub cwd: String,
    pub commit: Option<String>,
}

/// Asked by the gate for the folder to measure, with the realigned commit when there is one.
/// It outlives a leg: a run still queued asks it when it starts.
pub type CheckoutAt = Arc<dyn Fn(Option<&str>) -> MeasuredAt + Send + Sync>;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MeteredCard {
    pub status: String,
    pub project_id: String,
    pub delivery_branch: Option<String>,
    pub delivery_commit: Option<String>,
    pub node_run_id: Option<String>,
}

impl MeteredCard {
    fn is_delivered(&self) -> bool {
        [&self.delivery_branch, &self.delivery_commit]
            .iter()
            .all(|f| f.as_deref().is_some_and(|f| !f.is_empty()))
    }

    /// With its agent, or in front of a reviewer. Anywhere else nobody waits for the verdict.
    fn in_delivery(&self) -> bool {
        matches!(self.status.as_str(), "in_progress" | "review")
    }
}

/// The checks gate, the card and the throwaway checkouts: other cards.
pub trait MeterPorts: Send + Sync {
    fn card(&self, task_id: &str) -> Option<MeteredCard>;
    fn has_declared_checks(&self, project_id: &str) -> bool;
    /// The measure before review of a board with no commands: the pull request CI of the
    /// delivery, waited for with no place. `Some` is the red the agent has to read.
    fn entry_ci(&self, _task_id: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
    /// GitHub, asked before a place is taken. `None`: the card gets in line straight away.
    fn ci_first(&self) -> Option<Arc<dyn CiFirst>> {
        None
    }
    /// The server is on its way out: no wait goes on and no verdict is given.
    fn stopping(&self) -> bool {
        false
    }
    /// Can this server make checkouts at all.
    fn can_checkout(&self) -> bool {
        true
    }
    fn checkout(&self, task_id: &str) -> Result<Option<Arc<dyn NodeDeliveryCheckout>>, String>;
    /// One leg of the gate: `true` when it ran out of time and another leg must go on.
    fn run_gate(
        &self,
        task_id: &str,
        project_id: &str,
        leg: Duration,
        at: CheckoutAt,
    ) -> Result<bool, String>;
    /// Ends the gate's live run of this card (a queued one never starts) and returns when it is over.
    fn cancel_gate(&self, task_id: &str) -> Result<(), String>;
    /// Snapshots the delivery again: the realign moved the tip.
    fn recapture(&self, task_id: &str) -> Result<(), String>;
    fn try_land(&self, project_id: &str, task_id: &str) -> Result<(), String>;
    fn note(&self, task_id: &str, text: &str);
    /// The red the agent has to read, when it is its own.
    fn red_comment(&self, task_id: &str) -> Result<Option<String>, String>;
    fn log(&self, line: &str);
    fn exists(&self, path: &str) -> bool {
        std::path::Path::new(path).exists()
    }
}

#[derive(Clone, Copy, Debug)]
pub struct MeterLimits {
    pub leg: Duration,
    /// Legs before giving up on a round that never settles.
    pub max_legs: usize,
    pub max_parallel: usize,
}

impl Default for MeterLimits {
    fn default() -> Self {
        Self {
            leg: Duration::from_secs(60),
            max_legs: 80,
            max_parallel: 3,
        }
    }
}

/// Legs in a row a card must be seen out of delivery before its measure is dropped: a card put
/// back to work within a leg keeps the measure it has.
const AWAY_LEGS: u32 = 2;

/// The answer of the measure before review.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BeforeReview {
    /// Go on to review.
    Pass,
    /// The red the agent has to read.
    Red(String),
    NotMeasured,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Review,
    BeforeReview,
}

impl Kind {
    fn label(self) -> &'static str {
        match self {
            Kind::Review => "in review",
            Kind::BeforeReview => "prima della review", // allow-italian: words of a note on the card
        }
    }
}

type OnSlot = Box<dyn FnOnce() + Send>;

/// The answer of a measure; `None`: it left the line without a place.
type Answer = Option<BeforeReview>;

/// The answer of a measure, for whoever joined it.
#[derive(Default)]
struct Outcome {
    answer: Mutex<Option<Answer>>,
    ready: Condvar,
}

impl Outcome {
    fn set(&self, answer: Answer) {
        self.answer
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get_or_insert(answer);
        self.ready.notify_all();
    }
    fn wait(&self) -> Answer {
        let mut answer = self.answer.lock().unwrap_or_else(|p| p.into_inner());
        loop {
            if let Some(answer) = &*answer {
                return answer.clone();
            }
            answer = self.ready.wait(answer).unwrap_or_else(|p| p.into_inner());
        }
    }
}

struct Queued {
    kind: Kind,
    on_slot: Vec<OnSlot>,
    outcome: Arc<Outcome>,
}

#[derive(Default)]
struct State {
    /// Cards holding a place, with the number of their measure.
    measuring: HashMap<String, u64>,
    queued: HashMap<String, Queued>,
    count: u64,
}

pub struct NodeDeliveryMeter {
    ports: Arc<dyn MeterPorts>,
    limits: MeterLimits,
    slots: Slots,
    state: Mutex<State>,
    ended: Condvar,
}

/// Ends a measure however its body ends, a panic included.
struct Running<'a> {
    meter: &'a NodeDeliveryMeter,
    task_id: &'a str,
    outcome: Arc<Outcome>,
}

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.meter.state().measuring.remove(self.task_id);
        self.meter.ended.notify_all();
        self.outcome.set(Some(BeforeReview::NotMeasured));
    }
}

/// A card in line. Dropped without a place it leaves, and whoever joined it hears so.
struct InLine<'a> {
    meter: &'a NodeDeliveryMeter,
    task_id: &'a str,
    outcome: Arc<Outcome>,
    placed: bool,
}

impl Drop for InLine<'_> {
    fn drop(&mut self) {
        if !self.placed {
            self.meter.state().queued.remove(self.task_id);
            self.outcome.set(None);
        }
    }
}

/// Why a card may leave the line before its place comes.
#[derive(Clone, Copy)]
struct Patience<'a> {
    gate: &'a dyn CiFirst,
    /// Epoch ms.
    until: Option<i64>,
    ceiling: Option<Duration>,
}

/// Gives the checkout back however the measure ends.
struct Lease(Arc<Mutex<Arc<dyn NodeDeliveryCheckout>>>);

impl Lease {
    fn now(&self) -> Arc<dyn NodeDeliveryCheckout> {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }
    fn replace(&self, fresh: Arc<dyn NodeDeliveryCheckout>) {
        *self.0.lock().unwrap_or_else(|p| p.into_inner()) = fresh;
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.now().release();
    }
}

impl NodeDeliveryMeter {
    pub fn new(ports: Arc<dyn MeterPorts>, limits: MeterLimits) -> Self {
        Self {
            ports,
            slots: Slots::new(limits.max_parallel),
            limits,
            state: Mutex::default(),
            ended: Condvar::new(),
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// True only while the card holds a place.
    pub fn is_measuring(&self, task_id: &str) -> bool {
        self.state().measuring.contains_key(task_id)
    }

    /// True while the card waits for a place: it will be measured when one frees up.
    pub fn is_queued(&self, task_id: &str) -> bool {
        self.state().queued.contains_key(task_id)
    }

    fn log(&self, task_id: &str, line: &str) {
        self.ports
            .log(&format!("[node-meter] {}: {line}", head(task_id, 8)));
    }

    fn give_up(&self, task_id: &str, reason: &str) {
        self.log(task_id, reason);
        self.ports.note(task_id, reason);
    }

    /// Moves the checkout onto the realigned commit when the gate asks, so the bar runs on the
    /// tree that gets delivered. A stuck move repeats every leg: said once per commit.
    fn at(&self, task_id: &str, lease: &Lease) -> CheckoutAt {
        let (ports, lease, task_id) = (self.ports.clone(), lease.0.clone(), task_id.to_string());
        let said: Mutex<Option<String>> = Mutex::default();
        Arc::new(move |target| {
            let checkout = lease.lock().unwrap_or_else(|p| p.into_inner()).clone();
            if let Some(target) = target.filter(|t| !t.is_empty()) {
                if checkout.reattach(target) == Some(false) {
                    let mut said = said.lock().unwrap_or_else(|p| p.into_inner());
                    if said.as_deref() != Some(target) {
                        *said = Some(target.into());
                        let line = format!(
                            "non riportato sul commit riallineato {}, resto su quello che avevo",
                            head(target, 8)
                        ); // allow-italian: note on the card
                        ports.log(&format!("[node-meter] {}: {line}", head(&task_id, 8)));
                        ports.note(&task_id, &line);
                    }
                }
            }
            MeasuredAt {
                cwd: checkout.cwd(),
                commit: checkout.head(),
            }
        })
    }

    /// Asked after every pending leg: `true` once the card has left its delivery, with its run
    /// already ended. The run ends BEFORE the checkout goes, or a queued one would start later on
    /// a folder that is gone or that another card has taken.
    fn is_abandoned(&self, task_id: &str, away: &mut u32) -> Result<bool, String> {
        *away = if self.ports.card(task_id).is_some_and(|c| c.in_delivery()) {
            0
        } else {
            *away + 1
        };
        if *away < AWAY_LEGS {
            return Ok(false);
        }
        self.log(
            task_id,
            "card no longer in delivery, measure dropped and slot freed",
        );
        self.ports.cancel_gate(task_id)?;
        Ok(true)
    }

    /// Gets a place. `None`: the ceiling passed, GitHub has an answer now, or the server stops.
    fn place(&self, task_id: &str, patience: Option<Patience<'_>>) -> Option<Slot<'_>> {
        let mut turn = self.slots.queue();
        let poll = patience.map(|p| p.gate.poll());
        let mut ask_at = poll.map(|p| Instant::now() + p);
        loop {
            let nap = [
                ask_at.map(|at| at.saturating_duration_since(Instant::now())),
                patience.and_then(|p| p.until).map(left),
            ];
            if let Some(slot) = turn.wait(nap.into_iter().flatten().fold(NAP, Duration::min)) {
                return Some(slot);
            }
            if self.ports.stopping()
                || patience
                    .and_then(|p| p.until)
                    .is_some_and(|u| left(u).is_zero())
            {
                return None;
            }
            if let (Some(patience), Some(poll), true) = (
                patience,
                poll,
                ask_at.is_some_and(|at| at <= Instant::now()),
            ) {
                if matches!(
                    patience.gate.ci(task_id, false),
                    Ok(DeliveryCi::Green | DeliveryCi::Red { .. } | DeliveryCi::Running)
                ) {
                    return None;
                }
                ask_at = Some(Instant::now() + poll);
            }
        }
    }

    /// Runs `body` once the card holds a place. The card is read again by `body`: the queue can
    /// last long and the delivered commit can move meanwhile.
    fn in_slot(
        &self,
        task_id: &str,
        kind: Kind,
        on_slot: Option<OnSlot>,
        patience: Option<Patience<'_>>,
        body: impl FnOnce() -> BeforeReview,
    ) -> Answer {
        let outcome = Arc::new(Outcome::default());
        {
            let mut state = self.state();
            if let Some(waiting) = state.queued.get_mut(task_id) {
                let same = waiting.kind == kind;
                let (first, joined) = (waiting.kind.label(), waiting.outcome.clone());
                if same {
                    waiting.on_slot.extend(on_slot);
                }
                drop(state);
                if same {
                    self.give_up(task_id, &format!("misura {first} già in coda per un posto: questa richiesta si unisce a quella, nessuna seconda misura")); // allow-italian: note on the card
                    return joined.wait();
                }
                self.give_up(task_id, &format!("misura {first} già in coda per un posto: la misura {} non parte, conclude quella", kind.label())); // allow-italian: note on the card
                return Some(BeforeReview::NotMeasured);
            }
            state.queued.insert(
                task_id.into(),
                Queued {
                    kind,
                    on_slot: on_slot.into_iter().collect(),
                    outcome: outcome.clone(),
                },
            );
        }
        let mut line = InLine {
            meter: self,
            task_id,
            outcome: outcome.clone(),
            placed: false,
        };
        let slot = self.place(task_id, patience)?;
        line.placed = true;
        let ready = {
            let mut state = self.state();
            state.count += 1;
            let count = state.count;
            state.measuring.insert(task_id.into(), count);
            state
                .queued
                .remove(task_id)
                .map(|q| q.on_slot)
                .unwrap_or_default()
        };
        let running = Running {
            meter: self,
            task_id,
            outcome: outcome.clone(),
        };
        if let Some(patience) = patience {
            self.extend_for_measure(patience.gate, task_id, patience.ceiling);
        }
        for fire in ready {
            fire();
        }
        let answer = Some(body());
        outcome.set(answer.clone());
        drop(running);
        drop(slot);
        answer
    }

    /// Waits for the running measure of this card to end; `false` when the ceiling came first.
    fn wait_for_running(&self, task_id: &str, ceiling: Option<Duration>) -> bool {
        // A hung checkout never ends the running measure: the wait has its own ceiling.
        let deadline = ceiling.map(|c| Instant::now() + c);
        let mut state = self.state();
        while let Some(running) = state.measuring.get(task_id).copied() {
            drop(state);
            self.log(
                task_id,
                "misura già in corso, la consegna ne aspetta l'esito",
            ); // allow-italian: same line as Bun
            state = self.state();
            while state.measuring.get(task_id) == Some(&running) {
                state = match deadline.map(|d| d.saturating_duration_since(Instant::now())) {
                    None => self.ended.wait(state).unwrap_or_else(|p| p.into_inner()),
                    Some(left) if left.is_zero() => return false,
                    Some(left) => {
                        self.ended
                            .wait_timeout(state, left)
                            .unwrap_or_else(|p| p.into_inner())
                            .0
                    }
                };
            }
        }
        true
    }

    /// The same bar, measured while the card is still with its agent: nothing is offered to the
    /// land. `on_slot` fires once the measure holds a place: a caller's own ceiling starts there.
    /// `wait_ceiling`: longest wait that holds no place, for a measure of the same card already
    /// running and, with [`CiFirst`], for GitHub's CI or a free place.
    pub fn measure_before_review(
        &self,
        task_id: &str,
        on_slot: Option<OnSlot>,
        wait_ceiling: Option<Duration>,
    ) -> BeforeReview {
        // The delivery never enters review unmeasured: it measures its own commit after the running one.
        if !self.wait_for_running(task_id, wait_ceiling) {
            return BeforeReview::NotMeasured;
        }
        let Some(card) = self.ports.card(task_id).filter(MeteredCard::is_delivered) else {
            return BeforeReview::Pass;
        };
        if !self.ports.has_declared_checks(&card.project_id) {
            return match self.ports.entry_ci(task_id) {
                Ok(red) => red.map_or(BeforeReview::Pass, BeforeReview::Red),
                Err(error) => {
                    self.log(task_id, &error);
                    BeforeReview::NotMeasured
                }
            };
        }
        if !self.ports.can_checkout() {
            return BeforeReview::Pass;
        }
        let gate = self.ports.ci_first();
        // Every try of the line carries it, and it fires once.
        let on_slot = Arc::new(Mutex::new(on_slot));
        loop {
            let patience = match &gate {
                None => None,
                Some(gate) => match self.ask_ci_first(gate, task_id, wait_ceiling) {
                    First::Done(answer) => return answer,
                    First::Queue(until) => Some(Patience {
                        gate: gate.as_ref(),
                        until,
                        ceiling: wait_ceiling,
                    }),
                },
            };
            let fire = on_slot.clone();
            let fire: OnSlot = Box::new(move || {
                let fire = fire.lock().unwrap_or_else(|p| p.into_inner()).take();
                if let Some(fire) = fire {
                    fire();
                }
            });
            let measured = self.in_slot(task_id, Kind::BeforeReview, Some(fire), patience, || {
                self.before_review(task_id).unwrap_or_else(|error| {
                    self.give_up(
                        task_id,
                        &format!("misura prima della review fallita: {error}"),
                    ); // allow-italian: note on the card
                    BeforeReview::Pass
                })
            });
            if self.ports.stopping() {
                return BeforeReview::NotMeasured;
            }
            let Some(answer) = measured else {
                // The next turn asks GitHub again, and says why on the card when the ceiling is what passed.
                if patience
                    .and_then(|p| p.until)
                    .is_some_and(|u| left(u).is_zero())
                {
                    self.give_up(
                        task_id,
                        "nessun posto di misura libero entro il tetto: ricontrollo la CI di GitHub",
                    ); // allow-italian: note on the card
                }
                continue;
            };
            // Measured: the wait of this round is over.
            if let Some(gate) = gate
                .as_ref()
                .filter(|_| answer != BeforeReview::NotMeasured)
            {
                gate.write_wait(task_id, None);
            }
            return answer;
        }
    }

    fn before_review(&self, task_id: &str) -> Result<BeforeReview, String> {
        let Some(card) = self.ports.card(task_id).filter(MeteredCard::is_delivered) else {
            return Ok(BeforeReview::Pass);
        };
        // It left its delivery while it queued: no checkout, no run.
        if !card.in_delivery() {
            return Ok(BeforeReview::NotMeasured);
        }
        let Some(checkout) = self.ports.checkout(task_id)? else {
            return Ok(BeforeReview::Pass);
        };
        let lease = Lease(Arc::new(Mutex::new(checkout)));
        let at = self.at(task_id, &lease);
        let mut away = 0;
        for _ in 0..self.limits.max_legs {
            if !self
                .ports
                .run_gate(task_id, &card.project_id, self.limits.leg, at.clone())?
            {
                break;
            }
            if self.is_abandoned(task_id, &mut away)? {
                return Ok(BeforeReview::NotMeasured);
            }
        }
        drop(lease);
        // A round cut by the shutdown measured nothing.
        if self.ports.stopping() {
            return Ok(BeforeReview::NotMeasured);
        }
        self.ports.recapture(task_id)?;
        Ok(self
            .ports
            .red_comment(task_id)?
            .map_or(BeforeReview::Pass, BeforeReview::Red))
    }

    /// Measures a card in review, then offers it to the automatic land.
    pub fn measure(&self, task_id: &str) {
        if self.is_measuring(task_id) {
            self.log(task_id, "misura già in corso, nessuna seconda"); // allow-italian: same line as Bun
            return;
        }
        let in_review = |c: &MeteredCard| c.status == "review" && c.is_delivered();
        let Some(card) = self.ports.card(task_id).filter(in_review) else {
            return;
        };
        if !self.ports.has_declared_checks(&card.project_id) {
            return;
        }
        if !self.ports.can_checkout() {
            self.give_up(
                task_id,
                "nessun checkout disponibile su questo server per misurare una consegna di nodo",
            ); // allow-italian: note on the card
            return;
        }
        self.in_slot(task_id, Kind::Review, None, None, || {
            // Read again: the card may have left review, or moved its commit, while it waited.
            if let Some(card) = self.ports.card(task_id).filter(in_review) {
                if let Err(error) = self.in_review(task_id, &card) {
                    self.give_up(task_id, &format!("misura fallita: {error}")); // allow-italian: note on the card
                }
            }
            BeforeReview::NotMeasured
        });
    }

    fn in_review(&self, task_id: &str, card: &MeteredCard) -> Result<(), String> {
        let Some(checkout) = self.ports.checkout(task_id)? else {
            self.give_up(task_id, "nessun checkout su cui misurare"); // allow-italian: note on the card
            return Ok(());
        };
        let lease = Lease(Arc::new(Mutex::new(checkout)));
        let at = self.at(task_id, &lease);
        let mut away = 0;
        for _ in 0..self.limits.max_legs {
            // A command on a folder that is gone measures nothing: redo the checkout instead.
            if !self.ports.exists(&lease.now().cwd()) {
                self.log(task_id, "checkout sparito, lo rifaccio"); // allow-italian: same line as Bun
                let Ok(Some(fresh)) = self.ports.checkout(task_id) else {
                    self.give_up(task_id, "non misurato: checkout sparito"); // allow-italian: note on the card
                    return Ok(());
                };
                lease.replace(fresh);
                continue;
            }
            if !self
                .ports
                .run_gate(task_id, &card.project_id, self.limits.leg, at.clone())?
            {
                break;
            }
            if self.is_abandoned(task_id, &mut away)? {
                return Ok(());
            }
        }
        drop(lease);
        if self.ports.stopping() {
            return Ok(());
        }
        self.ports.recapture(task_id)?;
        self.ports.try_land(&card.project_id, task_id)
    }
}

#[cfg(test)]
#[path = "node_delivery_meter_tests.rs"]
mod tests;
