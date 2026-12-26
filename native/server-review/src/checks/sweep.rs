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

fn has_ask(t: &SweepTask) -> bool {
    !is_blank(t.human_ask.as_deref().unwrap_or(""))
}

fn filled(text: &Option<String>) -> Option<&str> {
    text.as_deref().filter(|t| !t.is_empty())
}

/// One sha may be the short form of the other.
fn same_sha(a: Option<&str>, b: Option<&str>) -> bool {
    let (Some(a), Some(b)) = (a, b) else { return false };
    let n = a.len().min(b.len());
    n >= 7 && a.as_bytes()[..n] == b.as_bytes()[..n]
}

/// A delivery without a verdict on the commit it delivers, that asks nobody anything.
pub fn unmeasured_in_review(t: &SweepTask) -> bool {
    if filled(&t.delivery_commit).is_none() || filled(&t.delivery_branch).is_none() || has_ask(t) {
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

    /// A green card whose pull request conflicts with main goes back to its agent.
    pub async fn probe_conflict(&self, t: &SweepTask) -> Result<bool, String> {
        let inner = &self.0;
        let Some(branch) = filled(&t.delivery_branch).filter(|_| !has_ask(t) && filled(&t.land_intent).is_none()) else { return Ok(false) };
        let now = (inner.now)();
        {
            let mut state = lock(&inner.state);
            if now - state.conflict_probed_at.get(&t.id).copied().unwrap_or(0) < PAUSE_MS {
                return Ok(false);
            }
            state.conflict_probed_at.insert(t.id.clone(), now);
        }
        if inner.desk.review_pr_mergeable(&t.id, branch).await.as_deref() != Some("CONFLICTING") {
            return Ok(false);
        }
        inner.desk.warn(&format!("[review-sweep] {}: verde ma la PR è in conflitto con main, torna all'agente", head16(&t.id, 8)));
        let why = format!(
            "La pull request di `{branch}` è in conflitto con main: così non può atterrare. \
             Rifai la base del ramo (`git fetch origin main && git rebase origin/main`, mai un merge di main nel ramo), risolvi durante la rebase, `git rebase --continue` e rimetti in review."
        );
        inner.desk.bounce_with_reason(&t.project_id, &t.id, &why, false)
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
        if has_ask(t) {
            return Ok(());
        }
        if desk.reviewer_covers(&t.project_id) {
            // Two past the cap marks the send back as done: never twice on one commit.
            if !commit.is_empty() && prev.is_some_and(|p| p.tries <= TRIES + 1) && desk.bounce_with_reason(&t.project_id, &t.id, &desk.no_outcome_message(&commit, TRIES), true)? {
                desk.set_remeasure(&t.id, &RemeasureRecord { commit, at: now, tries: TRIES + 2 })?;
            }
            return Ok(());
        }
        let question = format!(
            "La barra non dà un esito su `{}` dopo {TRIES} misure: leggi l'ultima riga dei check e decidi se serve un commit nuovo.",
            head16(&commit, 8)
        );
        // It stays in review either way.
        let _ = desk.ask_person(&t.id, &t.project_id, &question);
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
