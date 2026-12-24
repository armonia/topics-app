//! The one pass (KANBAN-RECON-01, 02): read the state of every open card of the
//! boards that switched the reconciler on, decide one step, and either record it
//! (`shadow`) or perform it once (`on`). It reacts to state, never to events.

use std::sync::{mpsc, Arc, Mutex, TryLockError};
use std::time::Duration;

use topics_server_core::rusqlite;

use super::decide::{decide, effect_state, EffectState, RETRY_BUSY_MS, RETRY_UNREADABLE_MS};
use super::{compare, observe, ActionKey, ActionState, CardFacts, Decision, Ledger, Mode};

/// How long an accepted request may stay invisible in the state before it is asked again.
pub const EFFECT_GRACE_MS: i64 = 15 * 60_000;
pub const FAILED_RETRY_MS: i64 = 5 * 60_000;
pub const MAX_ATTEMPTS: i64 = 3;
/// A read that hangs counts as a read that failed.
pub const READ_TIMEOUT: Duration = Duration::from_secs(90);

pub trait Facts: Send + Sync + 'static {
    /// Open cards of one board.
    fn open_cards(&self, project_id: &str) -> Result<Vec<String>, String>;
    /// `None` = the card does not exist any more. Must not write anything.
    fn read(&self, card_id: &str) -> Result<Option<CardFacts>, String>;
}

/// The only way the reconciler changes the world. `perform` REQUESTS the effect
/// and returns as soon as the request is durable on the other side: it must not
/// wait for a check run or a merge to finish, because one pass serves every card.
pub trait Effects: Send + Sync {
    fn perform(&self, key: &ActionKey, reason: &str) -> Result<(), String>;
}

/// The database of the ledger. Each call is one unit of work, committed on return.
pub trait Store: Send + Sync {
    fn with<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Ledger) -> rusqlite::Result<T> + Send + 'static,
    ) -> Result<T, String>;
}

pub struct Pass<S> {
    pub store: S,
    pub facts: Arc<dyn Facts>,
    /// Absent = this installation cannot act, and `on` behaves as `shadow`.
    pub effects: Option<Arc<dyn Effects>>,
    /// Only the primary server reconciles.
    pub is_active: Box<dyn Fn() -> bool + Send + Sync>,
    pub now: Box<dyn Fn() -> i64 + Send + Sync>,
    pub log: Box<dyn Fn(&str) + Send + Sync>,
    pub read_timeout: Duration,
    pub running: Mutex<()>,
}

impl<S: Store> Pass<S> {
    /// Blocks: call it off the async threads. Two callers share one pass: it
    /// never runs twice at once.
    pub fn run(&self) {
        let _held = match self.running.try_lock() {
            Ok(held) => held,
            Err(TryLockError::Poisoned(held)) => held.into_inner(),
            Err(TryLockError::WouldBlock) => {
                drop(self.running.lock());
                return;
            }
        };
        if !(self.is_active)() {
            return;
        }
        let boards = match self.store.with(|l| l.active_boards()) {
            Ok(boards) => boards,
            Err(error) => return (self.log)(&format!("[reconciler] boards not read: {error}")),
        };
        for (project, mode) in boards {
            let ids = self.facts.open_cards(&project).and_then(|mut ids| {
                // Cards seen last time are read once more, to see how they left.
                let board = project.clone();
                for id in self.store.with(move |l| l.card_ids(&board))? {
                    if !ids.contains(&id) {
                        ids.push(id);
                    }
                }
                Ok(ids)
            });
            let ids = match ids {
                Ok(ids) => ids,
                Err(error) => {
                    (self.log)(&format!("[reconciler] board {project} not read: {error}"));
                    continue;
                }
            };
            for id in ids {
                if let Err(error) = self.reconcile_card(&id, &project, mode == Mode::On) {
                    let short: String = id.chars().take(8).collect();
                    (self.log)(&format!("[reconciler] card {short}: {error}"));
                }
            }
        }
    }

    fn read_within(&self, card_id: &str) -> Result<Option<CardFacts>, String> {
        let (sender, receiver) = mpsc::channel();
        let (facts, id) = (self.facts.clone(), card_id.to_string());
        std::thread::spawn(move || {
            let _ = sender.send(facts.read(&id));
        });
        match receiver.recv_timeout(self.read_timeout) {
            Ok(read) => read,
            Err(mpsc::RecvTimeoutError::Timeout) => Err(format!("no answer in {} ms", self.read_timeout.as_millis())),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err("the read stopped".into()),
        }
    }

    /// Settles what earlier passes left open, then acts on the current state at most once.
    fn act_on(&self, f: &CardFacts, effects: &dyn Effects) -> Result<Decision, String> {
        let at = (self.now)();
        let hold = |reason: String, after: i64| Decision::Wait { reason, resume_at: at + after };
        let mut absent: Vec<ActionKey> = Vec::new();
        let card = f.card_id.clone();
        for row in self.store.with(move |l| l.open_actions(&card))? {
            let step = row.key.step.as_str();
            match effect_state(&row.key, f) {
                EffectState::Present => {
                    let key = row.key.clone();
                    self.store.with(move |l| l.settle(&key, ActionState::Done, at, None))?;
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
            Decision::Act { step, commit, round, .. } => {
                Some(ActionKey { card_id: f.card_id.clone(), step: *step, commit: commit.clone(), round: *round })
            }
            _ => None,
        };
        // The state no longer asks for these: they are not to be redone.
        // An unreadable fact gives "wait" without saying the step is gone: keep it open.
        let unreadable = matches!(&d, Decision::Wait { reason, .. } if reason.starts_with("cannot read"));
        for row in absent {
            if key.as_ref() != Some(&row) && !unreadable {
                self.store.with(move |l| l.settle(&row, ActionState::Dropped, at, None))?;
            }
        }
        let (Some(key), Decision::Act { step, reason, .. }) = (key, d.clone()) else { return Ok(d) };

        let asked = key.clone();
        let prior = self.store.with(move |l| l.action(&asked))?;
        let person = |reason: String| Decision::Person { reason, resume_at: at + 24 * 60 * 60_000 };
        let step = step.as_str();
        if let Some(prior) = prior.filter(|p| p.state != ActionState::Dropped && p.attempts >= MAX_ATTEMPTS) {
            return Ok(person(format!("{step} was tried {} times with no effect", prior.attempts)));
        }
        // The card too: an effect that closes it takes it out of the open list, and a restart must still find its key.
        let (card, project, decision) = (f.card_id.clone(), f.project_id.clone(), d.clone());
        let observed = observed_json(f);
        self.store.with(move |l| l.save_card(&card, &project, &decision, &observed, at))?;
        // The key is committed BEFORE the effect: a crash between the two is found on the next pass.
        let claimed = key.clone();
        if !self.store.with(move |l| l.claim(&claimed, at))? {
            return Ok(person(format!("{step} was already done once and the state asks for it again")));
        }
        let done = effects.perform(&key, &reason);
        let after = (self.now)();
        match done {
            Ok(()) => {
                self.store.with(move |l| l.settle(&key, ActionState::Sent, after, None))?;
                Ok(d)
            }
            Err(why) => {
                let note = why.clone();
                self.store.with(move |l| l.settle(&key, ActionState::Failed, after, Some(&note)))?;
                Ok(hold(format!("{step} failed: {why}"), FAILED_RETRY_MS))
            }
        }
    }

    fn reconcile_card(&self, card_id: &str, project_id: &str, acting: bool) -> Result<(), String> {
        let (card, project) = (card_id.to_string(), project_id.to_string());
        let id = card.clone();
        let prev = self.store.with(move |l| l.card(&id))?;
        let facts = match self.read_within(card_id) {
            Ok(facts) => facts,
            Err(why) => {
                let now = (self.now)();
                let decision = Decision::Wait { reason: format!("cannot read the card: {why}"), resume_at: now + RETRY_UNREADABLE_MS };
                let observed = prev.map_or_else(|| "{}".to_string(), |p| p.observed);
                return self.store.with(move |l| l.save_card(&card, &project, &decision, &observed, now));
            }
        };
        let Some(f) = facts else { return self.store.with(move |l| l.forget_card(&card)) };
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
                    for d in compare(prev, &f, (self.now)()) {
                        let at = (self.now)();
                        self.store.with(move |l| l.record_divergence(&d, at))?;
                    }
                }
                decide(&f, (self.now)())
            }
        };
        let closed = f.status == "done" || f.archived;
        let now = (self.now)();
        let observed = observed_json(&f);
        self.store.with(move |l| {
            if closed && l.open_actions(&card)?.is_empty() {
                l.forget_card(&card)
            } else {
                l.save_card(&card, &project, &decision, &observed, now)
            }
        })
    }
}

fn observed_json(f: &CardFacts) -> String {
    serde_json::to_string(&observe(f)).unwrap_or_else(|_| "{}".into())
}
