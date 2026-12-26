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
    Status, RETRY_BUSY_MS, RETRY_UNREADABLE_MS,
};

/// How long an accepted request may stay invisible in the state before it is asked again.
pub const EFFECT_GRACE_MS: i64 = 15 * 60_000;
pub const FAILED_RETRY_MS: i64 = 5 * 60_000;
pub const MAX_ATTEMPTS: i64 = 3;
/// A read that hangs counts as a read that failed.
pub const READ_TIMEOUT_MS: u64 = 90_000;

pub trait FactsPort: Send + Sync {
    /// Open cards of one board.
    fn open_cards(&self, project_id: &str) -> Result<Vec<String>, String>;
    /// `None` = the card does not exist any more. Must not write anything.
    fn read(&self, card_id: &str) -> Result<Option<CardFacts>, String>;
    /// Ready pull requests of the board no card carries. `None` = GitHub did not
    /// answer, or nobody can ask it: the stored list stays.
    fn ready_pulls(&self, _project_id: &str) -> Option<Vec<ReadyPull>> {
        None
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

    fn read_card(&self, card_id: &str) -> Result<Option<CardFacts>, String> {
        let (send, receive) = mpsc::channel();
        let (facts, id) = (self.facts.clone(), card_id.to_string());
        std::thread::spawn(move || {
            let _ = send.send(facts.read(&id));
        });
        receive
            .recv_timeout(Duration::from_millis(self.read_timeout_ms))
            .unwrap_or_else(|_| Err(format!("no answer in {} ms", self.read_timeout_ms)))
    }

    /// Settles what earlier passes left open, then acts on the current state at most once.
    fn act_on(&self, f: &CardFacts, effects: &dyn EffectPort) -> Result<Decision, String> {
        let at = self.now();
        let hold = |reason: String, after: i64| Decision::Wait { reason, resume_at: at + after };
        let mut absent: Vec<ActionKey> = Vec::new();
        for row in self.ledger(|l| l.open_actions(&f.card_id))? {
            let step = row.key.step.as_str();
            match effect_state(&row.key, f) {
                EffectState::Present => {
                    self.ledger(|l| l.settle(&row.key, ActionState::Done, at, None))?;
                    continue;
                }
                EffectState::InFlight => return Ok(hold(format!("{step} is in progress"), RETRY_BUSY_MS)),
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
            if row.state == ActionState::Failed && at - row.updated_at < FAILED_RETRY_MS {
                return Ok(hold(format!("{step} failed, trying again later"), FAILED_RETRY_MS));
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
        let (Some(key), Decision::Act { reason, .. }) = (key, &d) else { return Ok(d) };
        let step = key.step.as_str();

        let person = |reason: String| Decision::Person { reason, resume_at: at + 24 * 60 * 60_000 };
        let prior = self.ledger(|l| l.action(&key))?;
        if let Some(prior) = prior.filter(|p| p.state != ActionState::Dropped && p.attempts >= MAX_ATTEMPTS) {
            return Ok(person(format!("{step} was tried {} times with no effect", prior.attempts)));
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
            return Ok(hold(format!("{step} failed: {why}"), FAILED_RETRY_MS));
        }
        self.ledger(|l| l.settle(&key, ActionState::Sent, self.now(), None))?;
        Ok(d)
    }

    fn reconcile_card(&self, card_id: &str, project_id: &str, acting: bool) -> Result<(), String> {
        let prev = self.ledger(|l| l.card(card_id))?;
        let f = match self.read_card(card_id) {
            Ok(found) => found,
            Err(why) => {
                let now = self.now();
                let d = Decision::Wait { reason: format!("cannot read the card: {why}"), resume_at: now + RETRY_UNREADABLE_MS };
                let observed = prev.as_ref().map_or("{}", |p| p.observed.as_str());
                self.ledger(|l| l.save_card(card_id, project_id, &d, observed, now))?;
                return Ok(());
            }
        };
        let Some(f) = f else { return self.ledger(|l| l.forget_card(card_id)) };
        let decision = match self.effects.as_deref().filter(|_| acting) {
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
        self.ledger(|l| l.save_card(card_id, project_id, &decision, &observed, self.now()))?;
        Ok(())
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
            if let Some(pulls) = self.facts.ready_pulls(&project_id) {
                if let Err(error) = self.ledger(|l| l.save_pulls(&project_id, &pulls, self.now())) {
                    (self.log)(&format!("[reconciler] pull requests of {project_id} not written: {error}"));
                }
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
