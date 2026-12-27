//! The card that needs no one lands itself. The verdict is not a photograph: the
//! card, its files and the open turns are read again at every beat of the wait
//! and once more inside the repository's queue, a moment before the merge.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use serde::Serialize;
use topics_server_core::js::now_ms;

use super::places::{classify_delivery, may_land_alone_by_place, person_place, DeliveryTier};
use super::text::head;
use super::verdict::{auto_land_verdict, STALE_CHECKS_REASON};
use super::words::AUTO_LANDED;
use crate::api::{same_commit, touches_server};
use crate::conflict::git::BranchHead;
use crate::ports::{Answer, AutoLandDeps, BeforeMerge, StallCounter, StallRound, ThreadRules};

#[derive(Clone, Copy, Debug)]
pub struct AutoLandOptions {
    /// How often a waiting card is looked at again.
    pub poll: Duration,
    /// When a wait for the open turns is given up.
    pub max_wait: Duration,
}

impl Default for AutoLandOptions {
    fn default() -> Self {
        Self {
            poll: Duration::from_secs(15),
            max_wait: Duration::from_secs(3 * 60 * 60),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AutoLandOutcome {
    Queued,
    Waiting,
    Refused,
}

/// What a land rests on, all about one commit.
struct Decision {
    files: Vec<String>,
    commit: String,
}

struct Reading {
    delegated: bool,
    verdict: Result<(), String>,
    commit: String,
    checks_commit: Option<String>,
}

#[derive(Default)]
struct Memory {
    /// Cards waiting for the open turns.
    waiting: HashSet<String>,
    /// The one ask of each card that is between its arrival and "the land is
    /// queued". The cell says, once it knows, whether it went on to decide
    /// (`true`) or was turned away by the verdict or by an earlier land.
    asking: HashMap<String, Arc<OnceLock<bool>>>,
    /// The commit already offered to the land, per card: a refusal cannot change
    /// until the branch does, and a sweep must not offer it for ever.
    offered: HashMap<String, String>,
}

struct Inner {
    deps: Arc<dyn AutoLandDeps>,
    rules: Arc<dyn ThreadRules>,
    stall: Arc<dyn StallCounter>,
    options: AutoLandOptions,
    memory: Mutex<Memory>,
}

/// Lands a card when the verdict allows it. A diff that reloads the live server
/// waits for zero open turns first. The wait lives in this process: a restart
/// loses it, and the periodic sweep asks again.
#[derive(Clone)]
pub struct AutoLander(Arc<Inner>);

impl AutoLander {
    pub fn new(
        deps: Arc<dyn AutoLandDeps>,
        rules: Arc<dyn ThreadRules>,
        stall: Arc<dyn StallCounter>,
        options: AutoLandOptions,
    ) -> Self {
        Self(Arc::new(Inner {
            deps,
            rules,
            stall,
            options,
            memory: Mutex::default(),
        }))
    }

    fn memory(&self) -> MutexGuard<'_, Memory> {
        self.0.memory.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn log(&self, line: &str) {
        self.0.deps.log(line);
    }

    /// The card as it is now and the verdict on it, in one snapshot.
    fn read(&self, project_id: &str, task_id: &str) -> Reading {
        let unread = |why: &str| Reading {
            delegated: false,
            verdict: Err(why.to_owned()),
            commit: String::new(),
            checks_commit: None,
        };
        let deps = self.0.deps.as_ref();
        // Settings nobody could read never land "because we did not know".
        let (Ok(card), Ok(board)) = (deps.read(task_id, project_id), deps.board(project_id)) else {
            return unread("the card or its board could not be read");
        };
        let Some(card) = card else {
            return unread("the card is gone");
        };
        let delegated = deps.sight_delegated(task_id, project_id).unwrap_or(false);
        let verdict = auto_land_verdict(
            self.0.rules.as_ref(),
            &card.task,
            &board,
            &card.comments,
            delegated,
        );
        Reading {
            delegated,
            verdict,
            commit: card.task.delivery_commit.unwrap_or_default(),
            checks_commit: card.task.checks_commit,
        }
    }

    /// The verdict plus the paths of the delivery. `expected` is the commit a queued
    /// land was offered with: a card that moved on starts again from the new one.
    fn decide(
        &self,
        project_id: &str,
        task_id: &str,
        expected: Option<&str>,
    ) -> Result<Decision, String> {
        let deps = self.0.deps.as_ref();
        let Reading {
            delegated,
            verdict,
            commit,
            ..
        } = self.read(project_id, task_id);
        verdict?;
        if let Some(expected) = expected.filter(|e| !same_commit(Some(e), Some(&commit))) {
            return Err(format!(
                "the card moved to another commit ({} -> {}): it starts again from the new one",
                head(expected, 8),
                head(&commit, 8)
            ));
        }
        match deps.head(task_id) {
            Ok(BranchHead::Unknown) => {}
            Ok(BranchHead::At(at)) if same_commit(Some(&at), Some(&commit)) => {}
            Ok(BranchHead::At(at)) => {
                deps.head_moved(task_id);
                return Err(format!(
                    "the branch has a new head ({}) with no verdict and no checks of its own",
                    head(&at, 8)
                ));
            }
            Ok(BranchHead::Unreadable) | Err(_) => {
                return Err("the head of the branch could not be read".into())
            }
        }
        // A land that cannot say what it changes does not happen.
        let Ok(Some(files)) = deps.files(task_id, &commit) else {
            return Err("the files of the delivery could not be read".into());
        };
        let Ok(extra) = deps.person_paths(project_id) else {
            return Err("the board's paths a person must look at could not be read".into());
        };
        // A test or a document the bar's own configuration names is the judge, not a test.
        let candidates: Vec<String> = files
            .iter()
            .filter(|f| may_land_alone_by_place(f, &extra))
            .cloned()
            .collect();
        let mut judged = HashSet::new();
        if !candidates.is_empty() {
            let Ok(Some(named)) = deps.referenced(task_id, &commit, &candidates) else {
                return Err("what the bar's configuration names could not be read".into());
            };
            judged.extend(named);
        }
        let reading = classify_delivery(&files, &judged, &extra);
        // A delegated ok lifts ONLY the interface: security, money and the judge stay a person's.
        let only_interface = reading.files.iter().all(|f| {
            person_place(f, &extra).as_deref() == Some("interface") && !judged.contains(f)
        });
        if reading.tier == DeliveryTier::Person && !(delegated && only_interface) {
            deps.left_to_person(task_id, &commit);
            let shown = reading
                .files
                .iter()
                .take(3)
                .map(String::as_str)
                .collect::<Vec<_>>()
                .join(", ");
            return Err(format!(
                "the delivery touches what a person must look at ({shown})"
            ));
        }
        Ok(Decision { files, commit })
    }

    /// The card's own turn must be over whatever the diff: landing cuts it. A diff
    /// that reloads the server waits for every open turn.
    fn must_wait(&self, task_id: &str, files: &[String], inside_land: bool) -> Answer<bool> {
        let deps = self.0.deps.as_ref();
        if deps.card_turn_live(task_id)? {
            return Ok(true);
        }
        if !touches_server(Some(files)) || !deps.waits_for_turns(task_id)? {
            return Ok(false);
        }
        // Not knowing how many are open is a reason to wait.
        Ok(match deps.live_turns(inside_land) {
            Ok(turns) => turns.is_some_and(|n| n > 0),
            Err(_) => true,
        })
    }

    /// `commit` is the one the decision was taken on: the land is offered for it and for no other.
    fn land_now(&self, project_id: &str, task_id: &str, commit: &str) -> Answer<()> {
        self.memory()
            .offered
            .insert(task_id.to_owned(), commit.to_owned());
        let recheck: BeforeMerge = Arc::new({
            let (lander, project_id, task_id, commit) = (
                self.clone(),
                project_id.to_owned(),
                task_id.to_owned(),
                commit.to_owned(),
            );
            move |to_merge: Option<&str>| lander.recheck(&project_id, &task_id, &commit, to_merge)
        });
        self.0.deps.land(project_id, task_id, recheck)
    }

    /// Runs inside the repository's queue, a moment before the merge. A stop forgets
    /// the offer: it is the verdict changing, which the next ask reads for itself.
    fn recheck(
        &self,
        project_id: &str,
        task_id: &str,
        commit: &str,
        to_merge: Option<&str>,
    ) -> Answer<Option<String>> {
        let stop = |why: String| {
            self.forget(task_id);
            Ok(Some(why))
        };
        if !same_commit(to_merge, Some(commit)) {
            return stop(format!(
                "the land to merge ({}) is another commit than the one it was offered with ({})",
                head(to_merge.unwrap_or("none"), 8),
                head(commit, 8)
            ));
        }
        let decision = match self.decide(project_id, task_id, Some(commit)) {
            Ok(decision) => decision,
            Err(why) => return stop(why),
        };
        if self.must_wait(task_id, &decision.files, true)? {
            return stop("an agent turn is open, and landing would cut it: the land waits for the next round".into());
        }
        // Only now: "landed alone" must never stand above a refusal.
        if let Err(thrown) = self.0.deps.note(task_id, AUTO_LANDED) {
            self.log(&format!(
                "[auto-land] nota non scritta per {task_id}: Error: {}",
                thrown.0
            )); // allow-italian: the line Bun logs
        }
        Ok(None)
    }

    /// `quiet`: the sweep asks about the same refused cards every round, and says nothing.
    pub fn try_land(
        &self,
        project_id: &str,
        task_id: &str,
        quiet: bool,
    ) -> Answer<AutoLandOutcome> {
        self.answer(self.arrive(task_id), project_id, quiet)
    }

    /// Takes the place of an ask among those of its card, at once and asking
    /// nothing of the outside. Bun runs an ask up to its first wait before the
    /// next one starts, so the second of two finds the first in flight. Threads
    /// keep no such order: it is fixed here, where the ask arrives. Who hands
    /// asks to other threads calls this in the order they came in, then
    /// [`Self::answer`] on any of them.
    pub fn arrive(&self, task_id: &str) -> Arrival {
        Arrival {
            turn: self.turn(task_id),
            task_id: task_id.to_owned(),
        }
    }

    fn turn(&self, task_id: &str) -> Turn {
        let mut memory = self.memory();
        if let Some(earlier) = memory.asking.get(task_id) {
            return Turn::Behind(Arc::clone(earlier));
        }
        let gate = Arc::new(OnceLock::new());
        memory.asking.insert(task_id.to_owned(), Arc::clone(&gate));
        Turn::First(Asking {
            lander: self.clone(),
            task_id: task_id.to_owned(),
            gate,
        })
    }

    pub fn answer(
        &self,
        arrival: Arrival,
        project_id: &str,
        quiet: bool,
    ) -> Answer<AutoLandOutcome> {
        let Arrival { task_id, mut turn } = arrival;
        let task_id = task_id.as_str();
        let refuse = |why: &str| {
            if !quiet {
                self.log(&format!(
                    "[auto-land] {} resta in review: {why}",
                    head(task_id, 8)
                )); // allow-italian: the line Bun logs
            }
            Ok(AutoLandOutcome::Refused)
        };
        let first = self.read(project_id, task_id);
        if let Err(why) = &first.verdict {
            if why == STALE_CHECKS_REASON {
                let _ = self.0.deps.note_stale_checks(
                    task_id,
                    first.checks_commit.as_deref(),
                    &first.commit,
                );
            }
            return refuse(why);
        }
        let asking = loop {
            match turn {
                Turn::First(asking) => break asking,
                // The earlier ask was in flight when this one arrived, even if it has ended since.
                Turn::Behind(earlier) if *earlier.wait() => return Ok(AutoLandOutcome::Waiting),
                Turn::Behind(_) => turn = self.turn(task_id),
            }
        };
        {
            let memory = self.memory();
            if memory.waiting.contains(task_id) {
                return Ok(AutoLandOutcome::Waiting);
            }
            if memory.offered.get(task_id) == Some(&first.commit) {
                drop(memory);
                return refuse("this commit was already offered to the land");
            }
        }
        // Said before anything else is asked: those behind wait for this word.
        let _ = asking.gate.set(true);
        let decision = match self.decide(project_id, task_id, None) {
            Ok(decision) => decision,
            Err(why) => return refuse(&why),
        };
        if !self.must_wait(task_id, &decision.files, false)? {
            self.land_now(project_id, task_id, &decision.commit)?;
            return Ok(AutoLandOutcome::Queued);
        }
        self.memory().waiting.insert(task_id.to_owned());
        let (lander, project_id, task_id) =
            (self.clone(), project_id.to_owned(), task_id.to_owned());
        std::thread::spawn(move || lander.wait_for_turns(&project_id, &task_id));
        Ok(AutoLandOutcome::Waiting)
    }

    /// The whole decision again at every beat: in hours a card moves to a newer
    /// commit, is archived, or its agent asks something.
    fn wait_for_turns(&self, project_id: &str, task_id: &str) {
        let started = Instant::now();
        let short = head(task_id, 8);
        loop {
            std::thread::sleep(self.0.options.poll);
            let failed = |thrown: &crate::ports::Thrown| {
                self.log(&format!(
                    "[auto-land] {short} battito fallito, riprovo: Error: {}",
                    thrown.0
                ))
            }; // allow-italian: the line Bun logs
            let why = match self.decide(project_id, task_id, None) {
                Err(why) => why,
                Ok(_) if started.elapsed() > self.0.options.max_wait => {
                    "attesa dei turni scaduta".into()
                } // allow-italian: the line Bun logs
                Ok(decision) => match self.must_wait(task_id, &decision.files, false) {
                    Ok(true) => continue,
                    Err(thrown) => {
                        failed(&thrown);
                        continue;
                    }
                    Ok(false) => {
                        self.memory().waiting.remove(task_id);
                        if let Err(thrown) = self.land_now(project_id, task_id, &decision.commit) {
                            failed(&thrown);
                        }
                        return;
                    }
                },
            };
            self.memory().waiting.remove(task_id);
            self.log(&format!("[auto-land] {short} non atterra piu': {}", why)); // allow-italian: the line Bun logs
            return;
        }
    }

    /// Cards no longer in review start clean: sent back and delivered again at the
    /// same commit, they are asked again.
    pub fn forget_except(&self, in_review: &[String]) {
        self.memory().offered.retain(|id, _| in_review.contains(id));
        self.0.stall.keep_only(in_review);
    }

    /// A land that waits on GitHub is not a refusal: its commit may be offered again.
    pub fn forget(&self, task_id: &str) {
        self.memory().offered.remove(task_id);
    }

    /// A land stopped because main could not be fetched. While it retries, the
    /// offer is forgotten; when it gives up, the offer stays and a person decides.
    pub fn stale_base_round(&self, task_id: &str, stale: bool, now: Option<i64>) -> StallRound {
        let round = self
            .0
            .stall
            .round(task_id, stale, now.unwrap_or_else(now_ms));
        if stale && round.retry {
            self.forget(task_id);
        }
        round
    }

    pub fn is_waiting(&self, task_id: &str) -> bool {
        self.memory().waiting.contains(task_id)
    }
}

/// An ask that has arrived and is not answered yet.
pub struct Arrival {
    task_id: String,
    turn: Turn,
}

enum Turn {
    First(Asking),
    /// Another ask of the card got here earlier: its cell.
    Behind(Arc<OnceLock<bool>>),
}

/// Gives the card back to the next ask, however this one ends.
struct Asking {
    lander: AutoLander,
    task_id: String,
    gate: Arc<OnceLock<bool>>,
}

impl Drop for Asking {
    fn drop(&mut self) {
        self.lander.memory().asking.remove(&self.task_id);
        // After the removal: an ask that was waiting finds the place free.
        let _ = self.gate.set(false);
    }
}
