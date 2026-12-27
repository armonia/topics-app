//! State of a card to next step (`decide.ts`). Pure: no clock, no database, no
//! network. A fact that could not be read stops at the first place it is needed:
//! the answer is then "wait", never an action.

use super::{ActionKey, CardFacts, ChecksState, Decision, Fact, LandState, NoCodeVerdict, PrState, ReviewCi, ReviewState, Status, Step, TurnState};

pub const RETRY_UNREADABLE_MS: i64 = 5 * 60_000;
pub const RETRY_BUSY_MS: i64 = 5 * 60_000;
pub const RETRY_DEPENDENCY_MS: i64 = 30 * 60_000;
pub const PERSON_REMINDER_MS: i64 = 24 * 60 * 60_000;
/// A machine fault is rerun this many times per commit, then a person looks (KANBAN-RECON-07).
pub const MAX_CI_ATTEMPTS: i64 = 6;
pub const CI_RETRY_MS: i64 = 10 * 60_000;

pub fn same_commit(a: Option<&str>, b: Option<&str>) -> bool {
    let (Some(a), Some(b)) = (a.filter(|s| !s.is_empty()), b.filter(|s| !s.is_empty())) else { return false };
    let n = a.len().min(b.len());
    n >= 7 && a.as_bytes()[..n].eq_ignore_ascii_case(&b.as_bytes()[..n])
}

/// Why a card is sent back for its conflict: the port tells this bounce from a rejection by it.
pub const CONFLICT_BOUNCE_REASON: &str = "the branch conflicts with main";
/// Head of the reason of a send-back for a red pull request CI.
pub const PR_CI_RED_REASON: &str = "the pull request CI is red";
/// Reason of a review started although the pull request CI could not be read.
pub const REVIEW_CI_UNREAD_REASON: &str = "no review of the delivered commit, pull request CI not read";

pub fn decide(f: &CardFacts, now: i64) -> Decision {
    let until = |reason: &str, resume_at: i64| Decision::Wait { reason: reason.into(), resume_at, busy: false };
    let wait_after = |reason: String, after: i64| Decision::Wait { reason, resume_at: now + after, busy: false };
    let busy = |reason: &str| Decision::Wait { reason: reason.into(), resume_at: now + RETRY_BUSY_MS, busy: true };
    let wait = |reason: &str| wait_after(reason.into(), RETRY_BUSY_MS);
    let person = |reason: String| Decision::Person { reason, resume_at: now + PERSON_REMINDER_MS };
    let unread = |name: &str, why: &str| wait_after(format!("cannot read {name}: {why}"), RETRY_UNREADABLE_MS);
    let act_round = |step: Step, reason: &str, round: i64| Decision::Act {
        step,
        commit: f.commit.clone().unwrap_or_default(),
        round,
        reason: reason.into(),
    };
    let act = |step: Step, reason: &str| act_round(step, reason, f.round);
    macro_rules! read {
        ($fact:expr, $name:literal) => {
            match &$fact {
                Fact::Known(value) => value,
                Fact::Unknown(why) => return unread($name, why),
            }
        };
    }

    if f.archived || f.status == Status::Done {
        return Decision::None;
    }

    if f.holds.taken {
        return person("a person took the card".into());
    }
    if *read!(f.turn, "the agent's turn") == TurnState::Live {
        return busy("an agent is at work");
    }
    if let Some(question) = f.holds.question.as_deref().filter(|q| !q.is_empty()) {
        return person(format!("a question for a person: {question}"));
    }
    if f.holds.bounce_cap {
        return person("the bounce cap left the card to a person".into());
    }
    if let Some(at) = f.holds.deferred_until.filter(|at| *at > now) {
        return until("declared wait", at);
    }
    if f.holds.blocked {
        return wait_after("waiting on another card".into(), RETRY_DEPENDENCY_MS);
    }
    if f.status == Status::Backlog {
        return person("parked in backlog until a person moves it to todo".into());
    }

    let owners = &f.policy.owners;
    if matches!(f.status, Status::Todo | Status::InProgress) {
        if owners.work == "person" {
            return person("the work is a person's".into());
        }
        if let Some(why) = f.holds.handed_over.as_deref().filter(|w| f.status == Status::InProgress && !w.is_empty()) {
            return wait(why);
        }
        if !f.policy.dispatch_on {
            return wait_after("dispatch is off or paused for this board".into(), RETRY_DEPENDENCY_MS);
        }
        if let Some(at) = read!(f.quota, "the quota").filter(|at| *at > now) {
            return until("the model quota is spent", at);
        }
        if let Some(block) = read!(f.machine, "the machine").as_deref().filter(|b| !b.is_empty()) {
            return wait(&format!("no room to start an agent: {block}"));
        }
        let why = if f.status == Status::Todo { "queued with no agent" } else { "in progress with no live turn" };
        return act(Step::StartAgent, why);
    }

    // Review.
    let Some(commit) = f.commit.as_deref().filter(|c| !c.is_empty()) else {
        let Some(no_code) = &f.no_code else { return person("delivered without a commit: a person closes it".into()) };
        let proof = read!(*no_code, "the delivery without code");
        if f.holds.open_steps {
            return person("the card still has open steps".into());
        }
        return match proof.verdict {
            NoCodeVerdict::Wait => wait_after(proof.why.clone(), RETRY_DEPENDENCY_MS),
            NoCodeVerdict::Close => act(Step::Close, &proof.why),
            NoCodeVerdict::Person => person(proof.why.clone()),
        };
    };
    if *read!(f.land, "the land queue") == LandState::Queued {
        return busy("a merge is already in progress");
    }
    let branch = read!(f.branch, "git");
    let pr = read!(f.pr, "GitHub");
    if branch.on_main || pr.state == PrState::Merged {
        if let Some(outside) = branch.outside.as_deref().filter(|o| !o.is_empty()) {
            return person(format!("the branch also has commit {}, which is not on main", outside.get(..10).unwrap_or(outside)));
        }
        return act(Step::Close, "the delivered commit is already on main");
    }
    if !branch.exists {
        return person("the delivery branch is gone and its commit is not on main".into());
    }
    if f.holds.open_steps {
        return person("the card still has open steps".into());
    }
    if pr.conflicting {
        if owners.conflict == "person" {
            return person("the conflict with main is a person's to resolve".into());
        }
        if f.conflict_stuck {
            return person("the conflict with main is still there after the capped rounds".into());
        }
        return act(Step::Bounce, CONFLICT_BOUNCE_REASON);
    }

    // A red of the machine is rerun whether or not the board declares a bar: a merge needs the pull request green.
    if let Some(ci) = f.checks.known().filter(|c| same_commit(c.commit.as_deref(), Some(commit))) {
        let head = ci.head.as_deref().filter(|h| !h.is_empty());
        if (head.is_some() || f.policy.checks_declared) && ci.state == ChecksState::FailInfra {
            if ci.attempt >= MAX_CI_ATTEMPTS {
                let why = ci.why.as_deref().filter(|w| !w.is_empty()).map(|w| format!(": {w}")).unwrap_or_default();
                return person(format!("CI failed for a machine reason {} times on this commit{why}", ci.attempt));
            }
            let again = ci.failed_at.unwrap_or(0) + CI_RETRY_MS;
            if ci.attempt > 0 && again > now {
                return until("CI failed for a machine reason: rerun soon", again);
            }
            return Decision::Act {
                step: Step::RerunCi,
                commit: head.unwrap_or(commit).into(),
                round: ci.attempt,
                reason: "CI failed for a reason outside the code".into(),
            };
        }
        if head.is_some() && ci.state == ChecksState::Running && !matches!(f.review_ci, Some(ReviewCi::Expired { .. })) {
            return busy("CI is running on the pull request");
        }
    }

    if f.policy.checks_declared {
        let c = read!(f.checks, "the checks");
        if !same_commit(c.commit.as_deref(), Some(commit)) || c.state == ChecksState::Unmeasured {
            return act(Step::MeasureChecks, "no verdict on the delivered commit");
        }
        match c.state {
            ChecksState::Running => return busy("checks are running"),
            ChecksState::Fail => return act(Step::Bounce, "checks are red on the delivered commit"),
            _ => {}
        }
    }

    if owners.review == "person" {
        let r = read!(f.review, "the review");
        if r.state != ReviewState::Pass || !same_commit(r.commit.as_deref(), Some(commit)) {
            return person("waiting for a person's review".into());
        }
    } else if f.policy.review_required {
        let r = read!(f.review, "the review");
        if !same_commit(r.commit.as_deref(), Some(commit)) || r.state == ReviewState::None {
            // The reviewer starts on a green pull request only.
            return match &f.review_ci {
                Some(ReviewCi::Red { name }) => act(Step::Bounce, &format!("{PR_CI_RED_REASON}: {name}")),
                Some(ReviewCi::Waiting { why }) => wait(&format!("waiting for the pull request CI before the review: {why}")),
                Some(ReviewCi::Expired { why }) => person(format!("the pull request CI did not conclude, no reviewer started: {why}")),
                Some(ReviewCi::Unread) => act(Step::Review, REVIEW_CI_UNREAD_REASON),
                _ => act(Step::Review, "no review of the delivered commit"),
            };
        }
        if r.state == ReviewState::Running {
            return busy("the review is running");
        }
        if r.state == ReviewState::Reject {
            return act(Step::Bounce, "the review rejected the delivery");
        }
    }

    if !f.policy.merge_approved {
        return person("waiting for a person to approve the merge".into());
    }
    if pr.behind {
        return act(Step::RebaseBase, "the branch is behind main");
    }
    // Round 0: the retries of a merge are counted per commit, whatever the work round.
    act_round(Step::Merge, "green, approved, not on main yet", 0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EffectState {
    Present,
    InFlight,
    Absent,
    /// The card moved on: the request is over, whatever came of it.
    Moot,
    Unknown,
}

/// Is the effect of `key` already in the state? Asked before redoing anything
/// after a restart (KANBAN-RECON-02).
pub fn effect_state(key: &ActionKey, f: &CardFacts) -> EffectState {
    use EffectState::{Absent, InFlight, Moot, Present, Unknown};
    let closed = f.status == Status::Done || f.archived;
    // Sent back, another commit, or closed: a step on a delivery either happened or is moot.
    let moved = closed
        || f.status != Status::Review
        || (!key.commit.is_empty()
            && f.commit.is_some()
            && !same_commit(f.commit.as_deref(), Some(&key.commit)));
    fn from<T>(fact: &Fact<T>, read: impl FnOnce(&T) -> EffectState) -> EffectState {
        fact.known().map_or(EffectState::Unknown, read)
    }

    match key.step {
        Step::StartAgent => {
            if closed || f.status == Status::Review || f.round > key.round {
                return Present;
            }
            from(&f.turn, |t| if *t == TurnState::Live { InFlight } else { Absent })
        }
        Step::MeasureChecks => {
            if moved {
                return Present;
            }
            from(&f.checks, |c| {
                if !same_commit(c.commit.as_deref(), Some(&key.commit)) || c.state == ChecksState::Unmeasured {
                    Absent
                } else if c.state == ChecksState::Running {
                    InFlight
                } else {
                    Present
                }
            })
        }
        Step::Review => {
            if moved {
                return Present;
            }
            from(&f.review, |r| {
                if !same_commit(r.commit.as_deref(), Some(&key.commit)) || r.state == ReviewState::None {
                    Absent
                } else if r.state == ReviewState::Running {
                    InFlight
                } else {
                    Present
                }
            })
        }
        Step::RerunCi => {
            // Keyed by the commit the runs are about, which a realigned pull request moves past the delivery.
            if closed || f.status != Status::Review {
                return Present;
            }
            from(&f.checks, |c| {
                if !same_commit(c.head.as_deref().or(c.commit.as_deref()), Some(&key.commit)) {
                    Present
                } else if c.state == ChecksState::Running {
                    InFlight
                } else if matches!(c.state, ChecksState::Pass | ChecksState::Fail) || c.attempt > key.round {
                    Present
                } else {
                    Absent
                }
            })
        }
        Step::Bounce => {
            if moved || f.round > key.round {
                Present
            } else {
                Absent
            }
        }
        Step::RebaseBase => {
            if moved {
                return Present;
            }
            from(&f.pr, |p| if p.behind { Absent } else { Present })
        }
        Step::Merge => {
            if closed {
                return Present;
            }
            match f.land.known() {
                None => return Unknown,
                Some(LandState::Queued) => return InFlight,
                Some(LandState::Idle) => {}
            }
            // Sent back without landing: the attempt stays counted against its commit.
            if f.status != Status::Review {
                return Moot;
            }
            let (Some(branch), Some(pr)) = (f.branch.known(), f.pr.known()) else { return Unknown };
            if moved {
                Moot
            } else if branch.on_main || pr.state == PrState::Merged {
                Present
            } else {
                Absent
            }
        }
        Step::Close => {
            if closed {
                Present
            } else {
                Absent
            }
        }
    }
}
