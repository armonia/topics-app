//! `server/routes/tasks-review-sweep.ts`: cards in review that nobody measured are
//! measured again, a few times and not for ever.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::{Arc, Mutex};

use topics_server_core::js;

use super::gate::ChecksLeg;
use super::text::{head16, is_blank};
use crate::ports::checks::{lock, RemeasureRecord, ReviewDesk, SweepTask};

const PAUSE_MS: i64 = 30 * 60_000;
const TRIES: i64 = 3;
const LEGS: usize = 240;

/// Commit, tries and time of the latest measure, in table `tasks`.
pub const REMEASURE_COLUMNS: [&str; 3] = ["remeasure_commit", "remeasure_tries", "remeasure_at"];

/// Opening of the question older sweeps left on a commit with no verdict; no longer written, still taken back.
const NO_OUTCOME_ASK: &str = "La barra non dà un esito"; // allow-italian: user-facing board text

fn has_ask(t: &SweepTask) -> bool {
    !is_blank(t.human_ask.as_deref().unwrap_or(""))
}

/// A question that is somebody's: the sweep's own old one does not count.
fn asks_something(t: &SweepTask) -> bool {
    has_ask(t) && !t.human_ask.as_deref().unwrap_or("").trim_start().starts_with(NO_OUTCOME_ASK)
}

fn filled(text: &Option<String>) -> Option<&str> {
    text.as_deref().filter(|t| !t.is_empty())
}

/// A node's mirror of another board's card (`isNodeMirror`).
fn is_node_mirror(t: &SweepTask) -> bool {
    t.claude_task_id.as_deref().is_some_and(|id| id.starts_with("node-run:"))
}

/// One sha may be the short form of the other.
fn same_sha(a: Option<&str>, b: Option<&str>) -> bool {
    let (Some(a), Some(b)) = (a, b) else { return false };
    let n = a.len().min(b.len());
    n >= 7 && a.as_bytes()[..n] == b.as_bytes()[..n]
}

/// A delivery without a verdict on the commit it delivers, that asks nobody anything.
pub fn unmeasured_in_review(t: &SweepTask) -> bool {
    if filled(&t.delivery_commit).is_none() || filled(&t.delivery_branch).is_none() || asks_something(t) {
        return false;
    }
    match t.checks_state.as_deref() {
        None | Some("unknown") => true,
        Some("fail" | "pass") => !same_sha(t.checks_commit.as_deref(), t.delivery_commit.as_deref()),
        _ => false,
    }
}

/// In order of arrival.
pub fn sort_for_sweep(mut rows: Vec<SweepTask>) -> Vec<SweepTask> {
    rows.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    rows
}

/// First the cards a person already said to land, which only wait for the bar.
pub fn order_for_sweep(rows: Vec<SweepTask>) -> Vec<SweepTask> {
    let (mut first, rest): (Vec<_>, Vec<_>) = sort_for_sweep(rows).into_iter().partition(|t| t.land_intent.as_deref() == Some("human") && unmeasured_in_review(t));
    first.extend(rest);
    first
}

#[derive(Default)]
struct State {
    conflict_probed_at: HashMap<String, i64>,
    last_attempt: HashMap<String, (Option<String>, i64)>,
    measuring: HashSet<String>,
    /// Deliveries whose CI was read once more after the last try.
    reread: HashSet<String>,
}

struct Inner {
    desk: Arc<dyn ReviewDesk>,
    max_concurrent: usize,
    now: Box<dyn Fn() -> i64 + Send + Sync>,
    state: Mutex<State>,
}

#[derive(Clone)]
pub struct ReviewSweep(Arc<Inner>);

/// The place of a card among those being measured, given back however it ends.
struct Slot {
    inner: Arc<Inner>,
    task_id: String,
}

impl Drop for Slot {
    fn drop(&mut self) {
        lock(&self.inner.state).measuring.remove(&self.task_id);
    }
}

enum Step {
    Wait,
    /// Out of tries.
    Exhausted { prev: Option<RemeasureRecord>, now: i64 },
    Measure { slot: Slot, tries: i64, now: i64 },
}

impl ReviewSweep {
    pub fn new(desk: Arc<dyn ReviewDesk>, max_concurrent: usize) -> Self {
        Self::with_clock(desk, max_concurrent, js::now_ms)
    }

    pub fn with_clock(desk: Arc<dyn ReviewDesk>, max_concurrent: usize, now: impl Fn() -> i64 + Send + Sync + 'static) -> Self {
        Self(Arc::new(Inner { desk, max_concurrent: max_concurrent.max(1), now: Box::new(now), state: Mutex::default() }))
    }

    pub fn has_free_slot(&self) -> bool {
        lock(&self.0.state).measuring.len() < self.0.max_concurrent
    }

    pub fn is_measuring(&self, task_id: &str) -> bool {
        lock(&self.0.state).measuring.contains(task_id)
    }

    /// Is there a verdict this machine still owes on this card? Never on a board with no declared check, never on
    /// a node's mirror: the origin board owns that card.
    pub fn owes_measure(&self, t: &SweepTask) -> bool {
        !is_node_mirror(t) && unmeasured_in_review(t) && self.0.desk.declares_bar(&t.project_id)
    }

    /// Will the sweep still measure this commit by itself, or are its tries spent?
    pub fn will_measure(past: Option<&RemeasureRecord>, commit: &str) -> bool {
        past.is_none_or(|p| p.commit != commit || p.tries < TRIES)
    }

    /// The slot is taken before this returns, not when the future is first polled:
    /// the sweep asks `has_free_slot` for the next card right after.
    pub fn remeasure_in_review(&self, t: SweepTask) -> impl Future<Output = Result<(), String>> + Send + 'static {
        let step = self.first_step(&t);
        let inner = self.0.clone();
        async move {
            match step? {
                Step::Wait => Ok(()),
                Step::Exhausted { prev, now } => inner.exhausted(&t, prev, now).await,
                Step::Measure { slot, tries, now } => inner.measure(&t, slot, tries, now).await,
            }
        }
    }

    fn first_step(&self, t: &SweepTask) -> Result<Step, String> {
        let inner = &self.0;
        if is_node_mirror(t) || !inner.desk.declares_bar(&t.project_id) {
            return Ok(Step::Wait);
        }
        let now = (inner.now)();
        if lock(&inner.state).last_attempt.get(&t.id).is_some_and(|(commit, at)| *commit == t.delivery_commit && now - at < PAUSE_MS) {
            return Ok(Step::Wait);
        }
        let prev = inner.desk.remeasure(&t.id)?;
        let tries = prev.as_ref().filter(|p| Some(&p.commit) == t.delivery_commit.as_ref()).map_or(1, |p| p.tries + 1);
        if tries > TRIES {
            return Ok(Step::Exhausted { prev, now });
        }
        let mut state = lock(&inner.state);
        state.last_attempt.insert(t.id.clone(), (t.delivery_commit.clone(), now));
        state.measuring.insert(t.id.clone());
        Ok(Step::Measure { slot: Slot { inner: inner.clone(), task_id: t.id.clone() }, tries, now })
    }

    /// A card waiting in review whose pull request conflicts with main: the
    /// conflict step takes it. Asked of a green card, and of one with a decided land, whose
    /// land may wait on a CI that never runs on a conflict (and must not be in
    /// flight: then the conflict is that land's to meet).
    pub async fn probe_conflict(&self, t: &SweepTask) -> Result<bool, String> {
        let inner = &self.0;
        let Some(branch) = filled(&t.delivery_branch).filter(|_| !has_ask(t)) else { return Ok(false) };
        let decided = filled(&t.land_intent).is_some();
        let now = (inner.now)();
        {
            let mut state = lock(&inner.state);
            // A decided land is asked at every sweep: the pause would leave it queueing a land that cannot merge.
            if !decided && now - state.conflict_probed_at.get(&t.id).copied().unwrap_or(0) < PAUSE_MS {
                return Ok(false);
            }
            state.conflict_probed_at.insert(t.id.clone(), now);
        }
        if inner.desk.review_pr_mergeable(&t.id, branch).await.as_deref() != Some("CONFLICTING") {
            return Ok(false);
        }
        if inner.desk.conflict_for_person(&t.id, decided) {
            inner.desk.leave_conflict_to_person(&t.project_id, &t.id, filled(&t.delivery_commit));
            if decided {
                inner.desk.drop_land_for_conflict(&t.project_id, &t.id);
            }
            return Ok(false);
        }
        inner.desk.warn(&format!("[review-sweep] {}: la PR è in conflitto con main", head16(&t.id, 8)));
        inner.desk.return_conflict(&t.project_id, &t.id).await
    }
}

impl Inner {
    async fn exhausted(&self, t: &SweepTask, prev: Option<RemeasureRecord>, now: i64) -> Result<(), String> {
        let desk = &self.desk;
        let commit = t.delivery_commit.clone().unwrap_or_default();
        let key = format!("{}:{commit}", t.id);
        let read_before = lock(&self.state).reread.contains(&key);
        if !commit.is_empty() && !read_before && desk.github_ci_green(t).await {
            {
                let mut state = lock(&self.state);
                state.reread.insert(key);
            }
            desk.set_remeasure(&t.id, &RemeasureRecord { commit, at: now, tries: 0 })?;
            lock(&self.state).last_attempt.remove(&t.id);
            return Ok(());
        }
        // One note per commit, and the card stays where it is: two past the cap marks the note as written.
        if asks_something(t) || commit.is_empty() || !prev.is_some_and(|p| p.tries <= TRIES + 1) {
            return Ok(());
        }
        let note = || -> Result<(), String> {
            // The question an older sweep wrote is taken back: the note says it now.
            if has_ask(t) {
                desk.ask_person(&t.id, &t.project_id, "")?;
            }
            desk.add_note(&t.id, &desk.no_outcome_message(&commit, TRIES))?;
            desk.set_remeasure(&t.id, &RemeasureRecord { commit: commit.clone(), at: now, tries: TRIES + 2 })?;
            if let Some(fresh) = desk.task(&t.id) {
                desk.broadcast_updated(&fresh.project_id, &t.id);
            }
            Ok(())
        };
        if let Err(error) = note() {
            desk.warn(&format!("[review-sweep] {}: nota senza esito non scritta: {error}", head16(&t.id, 8))); // allow-italian: the line Bun logs
        }
        Ok(())
    }

    async fn measure(&self, t: &SweepTask, slot: Slot, tries: i64, now: i64) -> Result<(), String> {
        let desk = &self.desk;
        let commit = t.delivery_commit.clone().unwrap_or_default();
        desk.warn(&format!("[review-sweep] {}: nessun verdetto su {}, misuro la barra ({tries}/{TRIES})", head16(&t.id, 8), head16(&commit, 8)));
        let mut out = ChecksLeg::Nothing;
        for leg in 0..LEGS {
            out = desk.run_checks_gate(&t.id, &t.project_id, 60_000, leg == 0).await?;
            if out != ChecksLeg::Pending {
                break;
            }
        }
        // An interrupted measure is not a try.
        if matches!(out, ChecksLeg::Interrupted(_) | ChecksLeg::Pending) {
            return Ok(());
        }
        desk.set_remeasure(&t.id, &RemeasureRecord { commit, at: now, tries })?;
        if out == ChecksLeg::Nothing {
            // No worktree here: a node measures it, and the local place is free meanwhile.
            drop(slot);
            return desk.node_measure(&t.id).await;
        }
        desk.capture_delivery(&t.id).await?;
        let after = desk.task(&t.id);
        if let Some(after) = &after {
            desk.broadcast_updated(&after.project_id, &t.id);
        }
        if desk.bounce_red(&t.project_id, &t.id).await? {
            return Ok(());
        }
        if after.is_some_and(|a| a.checks_state.as_deref() == Some("pass")) {
            desk.after_delivery(&t.project_id, &t.id).await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::ports::checks::BoxFuture;

    /// A conflicting pull request, and a gate that gives no outcome.
    #[derive(Default)]
    struct Desk {
        person: bool,
        asked: AtomicUsize,
        returned: AtomicUsize,
        left: AtomicUsize,
        dropped: AtomicUsize,
        no_bar: bool,
        measured: AtomicUsize,
        noted: AtomicUsize,
        record: Mutex<Option<RemeasureRecord>>,
    }

    fn done<T: Send + 'static>(value: T) -> BoxFuture<T> {
        Box::pin(async move { value })
    }

    impl ReviewDesk for Desk {
        fn run_checks_gate(&self, _: &str, _: &str, _: i64, _: bool) -> BoxFuture<Result<ChecksLeg, String>> {
            self.measured.fetch_add(1, Ordering::SeqCst);
            done(Ok(ChecksLeg::Nothing))
        }
        fn capture_delivery(&self, _: &str) -> BoxFuture<Result<(), String>> {
            done(Ok(()))
        }
        fn node_measure(&self, _: &str) -> BoxFuture<Result<(), String>> {
            done(Ok(()))
        }
        fn bounce_red(&self, _: &str, _: &str) -> BoxFuture<Result<bool, String>> {
            done(Ok(false))
        }
        fn after_delivery(&self, _: &str, _: &str) -> BoxFuture<Result<(), String>> {
            done(Ok(()))
        }
        fn return_conflict(&self, _: &str, _: &str) -> BoxFuture<Result<bool, String>> {
            self.returned.fetch_add(1, Ordering::SeqCst);
            done(Ok(true))
        }
        fn leave_conflict_to_person(&self, _: &str, _: &str, _: Option<&str>) {
            self.left.fetch_add(1, Ordering::SeqCst);
        }
        fn review_pr_mergeable(&self, _: &str, _: &str) -> BoxFuture<Option<String>> {
            self.asked.fetch_add(1, Ordering::SeqCst);
            done(Some("CONFLICTING".into()))
        }
        fn declares_bar(&self, _: &str) -> bool {
            !self.no_bar
        }
        fn add_note(&self, _: &str, _: &str) -> Result<(), String> {
            self.noted.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
        fn conflict_for_person(&self, _: &str, _: bool) -> bool {
            self.person
        }
        fn drop_land_for_conflict(&self, _: &str, _: &str) {
            self.dropped.fetch_add(1, Ordering::SeqCst);
        }
        fn github_ci_green(&self, _: &SweepTask) -> BoxFuture<bool> {
            done(false)
        }
        fn ask_person(&self, _: &str, _: &str, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn task(&self, _: &str) -> Option<SweepTask> {
            None
        }
        fn broadcast_updated(&self, _: &str, _: &str) {}
        fn no_outcome_message(&self, _: &str, _: i64) -> String {
            String::new()
        }
        fn remeasure(&self, _: &str) -> Result<Option<RemeasureRecord>, String> {
            Ok(lock(&self.record).clone())
        }
        fn set_remeasure(&self, _: &str, record: &RemeasureRecord) -> Result<(), String> {
            *lock(&self.record) = Some(record.clone());
            Ok(())
        }
        fn warn(&self, _: &str) {}
    }

    /// With a declared check the fourth round writes the note; without one there is nothing to measure again.
    /// @covers KANBAN-REVIEW-PLACE-01
    #[tokio::test]
    async fn four_rounds_on_a_board_with_no_declared_check_write_no_note() {
        let task = SweepTask {
            id: "c".into(),
            project_id: "p".into(),
            delivery_branch: Some("topics/c".into()),
            delivery_commit: Some("0123456789abcdef".into()),
            human_ask: None,
            checks_state: None,
            checks_commit: None,
            created_at: String::new(),
            land_intent: None,
            claude_task_id: None,
        };
        for no_bar in [false, true] {
            let desk = Arc::new(Desk { no_bar, ..Desk::default() });
            let clock = Arc::new(AtomicUsize::new(0));
            let read = clock.clone();
            let sweep = ReviewSweep::with_clock(desk.clone(), 1, move || read.load(Ordering::SeqCst) as i64 * PAUSE_MS);
            for round in 1..=4 {
                clock.store(round, Ordering::SeqCst);
                assert_eq!(sweep.remeasure_in_review(task.clone()).await, Ok(()));
            }
            let count = |n: &AtomicUsize| n.load(Ordering::SeqCst);
            let expected = if no_bar { (0, 0) } else { (3, 1) };
            assert_eq!((count(&desk.measured), count(&desk.noted)), expected, "no_bar: {no_bar}");
            assert_eq!(sweep.owes_measure(&task), !no_bar);
        }
    }

    #[tokio::test]
    async fn a_decided_land_on_a_conflict_meets_the_step_or_a_person_at_every_sweep() {
        let task = SweepTask {
            id: "c".into(),
            project_id: "p".into(),
            delivery_branch: Some("topics/c".into()),
            delivery_commit: None,
            human_ask: None,
            checks_state: None,
            checks_commit: None,
            created_at: String::new(),
            land_intent: Some("human".into()),
            claude_task_id: None,
        };
        for person in [false, true] {
            let desk = Arc::new(Desk { person, ..Desk::default() });
            let sweep = ReviewSweep::new(desk.clone(), 1);
            for _ in 0..2 {
                assert_eq!(sweep.probe_conflict(&task).await, Ok(!person));
            }
            let count = |n: &AtomicUsize| n.load(Ordering::SeqCst);
            let theirs = if person { 2 } else { 0 };
            assert_eq!((count(&desk.asked), count(&desk.returned)), (2, 2 - theirs));
            assert_eq!((count(&desk.left), count(&desk.dropped)), (theirs, theirs));
        }
    }
}
