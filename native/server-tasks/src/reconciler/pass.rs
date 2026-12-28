//! The one pass (`pass.ts`): read the state of every open card of the boards that
//! switched the reconciler on, decide one step, and either record it (`shadow`)
//! or perform it once (`on`). It reacts to state, never to events.
//!
//! Blocking: it runs on a thread of its own, never on an async one.

use std::sync::{mpsc, Arc, Mutex, TryLockError};
use std::time::Duration;

use topics_server_core::rusqlite::{self, Connection};
use topics_server_core::Db;

use super::{
    compare, decide, effect_state, observe, ActionKey, ActionState, CardFacts, Decision, EffectPort, EffectState, Ledger, ReadyPull, ReconcilerMode,
    Status, Step, RETRY_BUSY_MS, RETRY_UNREADABLE_MS,
};

/// How long an accepted request may stay invisible in the state before it is asked again.
pub const EFFECT_GRACE_MS: i64 = 15 * 60_000;
pub const FAILED_RETRY_MS: i64 = 5 * 60_000;
pub const MAX_ATTEMPTS: i64 = 3;
/// A merge is retried this many times on one commit, no closer than [`MERGE_RETRY_MS`] (KANBAN-RECON-07).
pub const MERGE_MAX_ATTEMPTS: i64 = 6;
pub const MERGE_RETRY_MS: i64 = 10 * 60_000;
/// A card that stands still this long gets its reason written on it: with a 10 minute pass, within 30.
pub const EXPLAIN_AFTER_MS: i64 = 10 * 60_000;
const GAVE_UP: &str = "gave_up: ";
/// A read that hangs counts as a read that failed.
pub const READ_TIMEOUT_MS: u64 = 90_000;

pub trait FactsPort: Send + Sync {
    /// Open cards of one board.
    fn open_cards(&self, project_id: &str) -> Result<Vec<String>, String>;
    /// `None` = the card does not exist any more. Must not write anything.
    fn read(&self, card_id: &str) -> Result<Option<CardFacts>, String>;
    /// Ready pull requests no card carries; `None` = cannot tell, keep the last list.
    fn open_pulls(&self, _project_id: &str) -> Result<Option<Vec<ReadyPull>>, String> {
        Ok(None)
    }
}

type Now = Box<dyn Fn() -> i64 + Send + Sync>;

pub struct ReconcilerPass {
    pub db: Db,
    pub facts: Arc<dyn FactsPort>,
    /// `None` = this installation cannot act, and `on` behaves as `shadow`.
    pub effects: Option<Arc<dyn EffectPort>>,
    /// Only the primary server reconciles.
    pub is_active: Box<dyn Fn() -> bool + Send + Sync>,
    pub now: Now,
    pub log: Box<dyn Fn(&str) + Send + Sync>,
    pub read_timeout_ms: u64,
    pub running: Mutex<()>,
}

impl ReconcilerPass {
    fn now(&self) -> i64 {
        (self.now)()
    }

    /// One statement group of the ledger on the writer.
    fn ledger<T>(&self, f: impl FnOnce(&Ledger) -> rusqlite::Result<T>) -> Result<T, String> {
        self.db.write_blocking(|c: &Connection| f(&Ledger(c))).map_err(|e| e.to_string())
    }

    /// A read on a thread of its own, left behind when it does not answer in time.
    fn within<T: Send + 'static>(&self, read: impl FnOnce(&dyn FactsPort) -> Result<T, String> + Send + 'static) -> Result<T, String> {
        let (send, receive) = mpsc::channel();
        let facts = self.facts.clone();
        std::thread::spawn(move || {
            let _ = send.send(read(facts.as_ref()));
        });
        receive
            .recv_timeout(Duration::from_millis(self.read_timeout_ms))
            .unwrap_or_else(|_| Err(format!("no answer in {} ms", self.read_timeout_ms)))
    }

    /// Settles what earlier passes left open, then acts on the current state at most once.
    fn act_on(&self, f: &CardFacts, effects: &dyn EffectPort) -> Result<Decision, String> {
        let at = self.now();
        let hold = |reason: String, after: i64| Decision::Wait { reason, resume_at: at + after, busy: false };
        let mut absent: Vec<ActionKey> = Vec::new();
        for row in self.ledger(|l| l.open_actions(&f.card_id))? {
            let step = row.key.step.as_str();
            match effect_state(&row.key, f) {
                EffectState::Present => {
                    self.ledger(|l| l.settle(&row.key, ActionState::Done, at, None))?;
                    continue;
                }
                EffectState::Moot => {
                    self.ledger(|l| l.settle(&row.key, ActionState::Dropped, at, None))?;
                    continue;
                }
                EffectState::InFlight => return Ok(Decision::Wait { reason: format!("{step} is in progress"), resume_at: at + RETRY_BUSY_MS, busy: true }),
                EffectState::Unknown => {
                    let why = match decide(f, at) {
                        Decision::Wait { reason, .. } if reason.starts_with("cannot read") => reason,
                        _ => format!("cannot tell whether {step} already happened"),
                    };
                    return Ok(hold(why, RETRY_UNREADABLE_MS));
                }
                EffectState::Absent => {}
            }
            if row.state == ActionState::Sent && at - row.updated_at < EFFECT_GRACE_MS {
                return Ok(hold(format!("{step} was requested, waiting to see it"), RETRY_BUSY_MS));
            }
            let retry = if matches!(row.key.step, Step::Merge | Step::RerunCi) { MERGE_RETRY_MS } else { FAILED_RETRY_MS };
            if row.state == ActionState::Failed && at - row.updated_at < retry {
                return Ok(hold(format!("{step} failed, trying again later"), retry));
            }
            absent.push(row.key);
        }

        let d = decide(f, at);
        let key = match &d {
            Decision::Act { step, commit, round, .. } => Some(ActionKey { card_id: f.card_id.clone(), step: *step, commit: commit.clone(), round: *round }),
            _ => None,
        };
        // The state no longer asks for these: they are not to be redone.
        for row in &absent {
            // An unreadable fact gives "wait" without saying the step is gone: keep it open.
            let unread = matches!(&d, Decision::Wait { reason, .. } if reason.starts_with("cannot read"));
            if key.as_ref() != Some(row) && !unread {
                self.ledger(|l| l.settle(row, ActionState::Dropped, at, None))?;
            }
        }
        let person = |reason: String| Decision::Person { reason, resume_at: at + 24 * 60 * 60_000 };
        // A merge already given up on this commit stays given up until somebody asks for the land again.
        let closing = key.as_ref().is_some_and(|k| k.step == Step::Close);
        if let Some(commit) = f.commit.as_ref().filter(|c| f.status == Status::Review && !c.is_empty() && !closing) {
            let merge = ActionKey { card_id: f.card_id.clone(), step: Step::Merge, commit: commit.clone(), round: 0 };
            let note = self.ledger(|l| l.action(&merge))?.and_then(|row| row.note);
            if let Some(why) = note.as_deref().and_then(|n| n.strip_prefix(GAVE_UP)) {
                if !f.policy.land_requested {
                    return Ok(person(why.to_string()));
                }
                self.ledger(|l| l.reset(&merge))?;
            }
        }
        let (Some(key), Decision::Act { reason, .. }) = (key, &d) else { return Ok(d) };
        let step = key.step.as_str();
        if !effects.can(key.step, f) {
            return Ok(hold(format!("the next step is {step}, left to the existing automation"), RETRY_BUSY_MS));
        }

        let merging = key.step == Step::Merge;
        // Dropped rows of a merge still count: a card sent back and forth on one commit must reach the cap.
        let prior = self.ledger(|l| l.action(&key))?.filter(|p| merging || p.state != ActionState::Dropped);
        if let Some(prior) = prior.filter(|p| p.attempts >= if merging { MERGE_MAX_ATTEMPTS } else { MAX_ATTEMPTS }) {
            if !merging {
                return Ok(person(format!("{step} was tried {} times with no effect", prior.attempts)));
            }
            let last = f.land_failure.as_deref().filter(|w| !w.is_empty()).map(|w| format!(": {w}")).unwrap_or_default();
            let why = format!("merge was tried {} times with no effect{last}", prior.attempts);
            effects.give_up(&key, &why)?;
            self.ledger(|l| l.settle(&key, ActionState::Dropped, at, Some(&format!("{GAVE_UP}{why}"))))?;
            return Ok(person(why));
        }
        // The card too: an effect that closes it takes it out of the open list, and a restart must still find its key.
        let observed = serde_json::to_string(&observe(f)).map_err(|e| e.to_string())?;
        self.ledger(|l| l.save_card(&f.card_id, &f.project_id, &d, &observed, at))?;
        // The key is committed BEFORE the effect: a crash between the two is found on the next pass.
        if !self.ledger(|l| l.claim(&key, at))? {
            return Ok(person(format!("{step} was already done once and the state asks for it again")));
        }
        if let Err(why) = effects.perform(&key, reason) {
            self.ledger(|l| l.settle(&key, ActionState::Failed, self.now(), Some(&why)))?;
            return Ok(hold(format!("{step} failed: {why}"), if merging { MERGE_RETRY_MS } else { FAILED_RETRY_MS }));
        }
        self.ledger(|l| l.settle(&key, ActionState::Sent, self.now(), None))?;
        Ok(d)
    }

    fn reconcile_card(&self, card_id: &str, project_id: &str, acting: bool) -> Result<(), String> {
        let prev = self.ledger(|l| l.card(card_id))?;
        let id = card_id.to_string();
        let f = match self.within(move |facts| facts.read(&id)) {
            Ok(found) => found,
            Err(why) => {
                let now = self.now();
                let d = Decision::Wait { reason: format!("cannot read the card: {why}"), resume_at: now + RETRY_UNREADABLE_MS, busy: false };
                let observed = prev.as_ref().map_or("{}", |p| p.observed.as_str());
                self.ledger(|l| l.save_card(card_id, project_id, &d, observed, now))?;
                return Ok(());
            }
        };
        let Some(f) = f else { return self.ledger(|l| l.forget_card(card_id)) };
        let effects = self.effects.as_deref().filter(|_| acting);
        let decision = match effects {
            Some(effects) => {
                // The role may have moved while the facts were read.
                if !(self.is_active)() {
                    return Ok(());
                }
                self.act_on(&f, effects)?
            }
            None => {
                if let Some(prev) = &prev {
                    for d in compare(prev, &f, self.now()) {
                        self.ledger(|l| l.record_divergence(&d, self.now()))?;
                    }
                }
                decide(&f, self.now())
            }
        };
        let closed = f.status == Status::Done || f.archived;
        if closed && self.ledger(|l| l.open_actions(card_id))?.is_empty() {
            return self.ledger(|l| l.forget_card(card_id));
        }
        let observed = serde_json::to_string(&observe(&f)).map_err(|e| e.to_string())?;
        let saved = self.ledger(|l| l.save_card(card_id, project_id, &decision, &observed, self.now()))?;
        let Some(effects) = effects.filter(|_| matches!(saved, Decision::Wait { busy: false, .. } | Decision::Person { .. })) else { return Ok(()) };
        let since = self.ledger(|l| l.card(card_id))?.map_or_else(|| self.now(), |c| c.since);
        if self.now() - since >= EXPLAIN_AFTER_MS {
            effects.explain(card_id, &saved)?;
        }
        Ok(())
    }

    fn list_pulls(&self, project_id: &str) -> Result<(), String> {
        let board = project_id.to_string();
        let Some(pulls) = self.within(move |facts| facts.open_pulls(&board))? else { return Ok(()) };
        self.ledger(|l| l.save_pulls(project_id, &pulls, self.now()))
    }

    fn pass(&self) {
        if !(self.is_active)() {
            return;
        }
        // Reading only: with no board switched on, the writer is never taken.
        let boards = self.db.read_blocking(|c| Ledger(c).active_boards());
        let boards = match boards {
            Ok(boards) => boards,
            Err(error) => return (self.log)(&format!("[reconciler] boards not read: {error}")),
        };
        for (project_id, mode) in boards {
            // Cards seen last time are read once more, to see how they left.
            let ids = self.facts.open_cards(&project_id).and_then(|mut ids| {
                for id in self.ledger(|l| l.card_ids(&project_id))? {
                    if !ids.contains(&id) {
                        ids.push(id);
                    }
                }
                Ok(ids)
            });
            let ids = match ids {
                Ok(ids) => ids,
                Err(error) => {
                    (self.log)(&format!("[reconciler] board {project_id} not read: {error}"));
                    continue;
                }
            };
            for id in ids {
                if let Err(error) = self.reconcile_card(&id, &project_id, mode == ReconcilerMode::On) {
                    (self.log)(&format!("[reconciler] card {}: {error}", id.chars().take(8).collect::<String>()));
                }
            }
            if let Err(error) = self.list_pulls(&project_id) {
                (self.log)(&format!("[reconciler] pull requests of {project_id} not read: {error}"));
            }
        }
    }

    /// Two callers share one pass: it never runs twice at once.
    pub fn run(&self) {
        match self.running.try_lock() {
            Ok(_held) => self.pass(),
            Err(TryLockError::Poisoned(poisoned)) => {
                let _held = poisoned.into_inner();
                self.pass();
            }
            // Another caller's pass: wait for it, and do not start a second one.
            Err(TryLockError::WouldBlock) => drop(self.running.lock()),
        }
    }
}
