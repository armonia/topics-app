//! State of a card to next step (`decide.ts`). Pure: no clock, no database, no
//! network. A fact that could not be read stops at the first place it is needed:
//! the answer is then "wait", never an action.

use super::{ReviewCi, ActionKey, CardFacts, ChecksState, Decision, Fact, LandState, PrState, ReviewState, Status, Step, TurnState};

pub const RETRY_UNREADABLE_MS: i64 = 5 * 60_000;
pub const RETRY_BUSY_MS: i64 = 5 * 60_000;
pub const RETRY_DEPENDENCY_MS: i64 = 30 * 60_000;
pub const PERSON_REMINDER_MS: i64 = 24 * 60 * 60_000;
/// A machine fault is rerun this many times, then a person looks.
pub const MAX_CI_ATTEMPTS: i64 = 3;

pub fn same_commit(a: Option<&str>, b: Option<&str>) -> bool {
    let (Some(a), Some(b)) = (a.filter(|s| !s.is_empty()), b.filter(|s| !s.is_empty())) else { return false };
    let n = a.len().min(b.len());
    n >= 7 && a.as_bytes()[..n].eq_ignore_ascii_case(&b.as_bytes()[..n])
}

/// Head of the reason of a send-back for a red pull request CI.
pub const PR_CI_RED_REASON: &str = "the pull request CI is red";
/// Reason of a review started although the pull request CI could not be read.
pub const REVIEW_CI_UNREAD_REASON: &str = "no review of the delivered commit, pull request CI not read";

pub fn decide(f: &CardFacts, now: i64) -> Decision {
    let wait_after = |reason: String, after: i64| Decision::Wait { reason, resume_at: now + after };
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

    if *read!(f.turn, "the agent's turn") == TurnState::Live {
        return wait("an agent is at work");
    }
    if let Some(question) = f.holds.question.as_deref().filter(|q| !q.is_empty()) {
        return person(format!("a question for a person: {question}"));
    }
    if f.holds.bounce_cap {
        return person("the bounce cap left the card to a person".into());
    }
    if let Some(until) = f.holds.deferred_until.filter(|until| *until > now) {
        return Decision::Wait { reason: "declared wait".into(), resume_at: until };
    }
    if f.holds.blocked {
        return wait_after("waiting on another card".into(), RETRY_DEPENDENCY_MS);
    }
    if f.status == Status::Backlog {
        return person("parked in backlog until a person moves it to todo".into());
    }

    if matches!(f.status, Status::Todo | Status::InProgress) {
        if !f.policy.dispatch_on {
            return wait_after("dispatch is off or paused for this board".into(), RETRY_DEPENDENCY_MS);
        }
        if let Some(until) = read!(f.quota, "the quota").filter(|until| *until > now) {
            return Decision::Wait { reason: "the model quota is spent".into(), resume_at: until };
        }
        if let Some(block) = read!(f.machine, "the machine").as_deref().filter(|b| !b.is_empty()) {
            return wait(&format!("no room to start an agent: {block}"));
        }
        let why = if f.status == Status::Todo { "queued with no agent" } else { "in progress with no live turn" };
        return act(Step::StartAgent, why);
    }

    // Review.
    let Some(commit) = f.commit.as_deref().filter(|c| !c.is_empty()) else {
        return person("delivered without a commit: a person closes it".into());
    };
    if *read!(f.land, "the land queue") == LandState::Queued {
        return wait("a merge is already in progress");
    }
    let branch = read!(f.branch, "git");
    let pr = read!(f.pr, "GitHub");
    if branch.on_main || pr.state == PrState::Merged {
        return act(Step::Close, "the delivered commit is already on main");
    }
    if !branch.exists {
        return person("the delivery branch is gone and its commit is not on main".into());
    }
    if f.holds.open_steps {
        return person("the card still has open steps".into());
    }
    if pr.conflicting {
        return act(Step::Bounce, "the branch conflicts with main");
    }

    if f.policy.checks_declared {
        let c = read!(f.checks, "the checks");
        if !same_commit(c.commit.as_deref(), Some(commit)) || c.state == ChecksState::Unmeasured {
            return act(Step::MeasureChecks, "no verdict on the delivered commit");
        }
        match c.state {
            ChecksState::Running => return wait("checks are running"),
            ChecksState::FailInfra => {
                if c.attempt >= MAX_CI_ATTEMPTS {
                    return person(format!("CI failed for a machine reason {} times on this commit", c.attempt));
                }
                return act_round(Step::RerunCi, "CI failed for a reason outside the code", c.attempt);
            }
            ChecksState::Fail => return act(Step::Bounce, "checks are red on the delivered commit"),
            _ => {}
        }
    }

    if f.policy.review_required {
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
            return wait("the review is running");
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
    act(Step::Merge, "green, approved, not on main yet")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EffectState {
    Present,
    InFlight,
    Absent,
    Unknown,
}

/// Is the effect of `key` already in the state? Asked before redoing anything
/// after a restart (KANBAN-RECON-02).
pub fn effect_state(key: &ActionKey, f: &CardFacts) -> EffectState {
    use EffectState::{Absent, InFlight, Present, Unknown};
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
            if moved {
                return Present;
            }
            from(&f.checks, |c| {
                if c.state == ChecksState::Running {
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
            if closed || f.status != Status::Review {
                return Present;
            }
            let (Some(branch), Some(pr), Some(land)) = (f.branch.known(), f.pr.known(), f.land.known()) else { return Unknown };
            // The commit that was asked to merge, not whatever the card delivers now.
            if !moved && (branch.on_main || pr.state == PrState::Merged) {
                Present
            } else if *land == LandState::Queued {
                InFlight
            } else if moved {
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
