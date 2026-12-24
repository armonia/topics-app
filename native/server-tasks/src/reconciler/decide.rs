//! State of a card -> next step. Pure: no clock, no database, no network
//! (KANBAN-RECON-01). At most one step, and every open card gets an answer.
//!
//! A fact that could not be read stops at the first place it is needed: the
//! answer is then "wait", never an action.

use super::{ActionKey, CardFacts, ChecksState, Decision, PrState, ReviewState, Step};

pub const RETRY_UNREADABLE_MS: i64 = 5 * 60_000;
pub const RETRY_BUSY_MS: i64 = 5 * 60_000;
pub const RETRY_DEPENDENCY_MS: i64 = 30 * 60_000;
pub const PERSON_REMINDER_MS: i64 = 24 * 60 * 60_000;
/// A machine fault is rerun this many times, then a person looks.
pub const MAX_CI_ATTEMPTS: i64 = 3;

pub fn same_commit(a: Option<&str>, b: Option<&str>) -> bool {
    let (Some(a), Some(b)) = (a, b) else { return false };
    let n = a.len().min(b.len());
    n >= 7 && a.as_bytes()[..n].eq_ignore_ascii_case(&b.as_bytes()[..n])
}

pub fn decide(f: &CardFacts, now: i64) -> Decision {
    let wait = |reason: String, after: i64| Decision::Wait { reason, resume_at: now + after };
    let busy = |reason: &str| wait(reason.into(), RETRY_BUSY_MS);
    let person = |reason: String| Decision::Person { reason, resume_at: now + PERSON_REMINDER_MS };
    let unread = |name: &str, why: &str| wait(format!("cannot read {name}: {why}"), RETRY_UNREADABLE_MS);
    let act_at = |step: Step, reason: &str, round: i64| Decision::Act {
        step,
        commit: f.commit.clone().unwrap_or_default(),
        round,
        reason: reason.into(),
    };
    let act = |step: Step, reason: &str| act_at(step, reason, f.round);
    let status = f.status.as_str();

    if f.archived || status == "done" {
        return Decision::None;
    }

    match &f.turn_live {
        Err(why) => return unread("the agent's turn", why),
        Ok(true) => return busy("an agent is at work"),
        Ok(false) => {}
    }
    if let Some(question) = f.holds.question.as_deref().filter(|q| !q.is_empty()) {
        return person(format!("a question for a person: {question}"));
    }
    if f.holds.bounce_cap {
        return person("the bounce cap left the card to a person".into());
    }
    if let Some(until) = f.holds.deferred_until.filter(|u| *u > now) {
        return Decision::Wait { reason: "declared wait".into(), resume_at: until };
    }
    if f.holds.blocked {
        return wait("waiting on another card".into(), RETRY_DEPENDENCY_MS);
    }
    if status == "backlog" {
        return person("parked in backlog until a person moves it to todo".into());
    }

    if status == "todo" || status == "in_progress" {
        if !f.policy.dispatch_on {
            return wait("dispatch is off or paused for this board".into(), RETRY_DEPENDENCY_MS);
        }
        match &f.quota_spent_until {
            Err(why) => return unread("the quota", why),
            Ok(Some(until)) if *until > now => return Decision::Wait { reason: "the model quota is spent".into(), resume_at: *until },
            Ok(_) => {}
        }
        match &f.machine_block {
            Err(why) => return unread("the machine", why),
            Ok(Some(block)) if !block.is_empty() => return wait(format!("no room to start an agent: {block}"), RETRY_BUSY_MS),
            Ok(_) => {}
        }
        return act(Step::StartAgent, if status == "todo" { "queued with no agent" } else { "in progress with no live turn" });
    }

    // Review.
    let commit = f.commit.as_deref().filter(|c| !c.is_empty());
    if commit.is_none() {
        return person("delivered without a commit: a person closes it".into());
    }
    match &f.land_queued {
        Err(why) => return unread("the land queue", why),
        Ok(true) => return busy("a merge is already in progress"),
        Ok(false) => {}
    }
    let branch = match &f.branch {
        Err(why) => return unread("git", why),
        Ok(branch) => branch,
    };
    let pr = match &f.pr {
        Err(why) => return unread("GitHub", why),
        Ok(pr) => pr,
    };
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
        let c = match &f.checks {
            Err(why) => return unread("the checks", why),
            Ok(c) => c,
        };
        if !same_commit(c.commit.as_deref(), commit) || c.state == ChecksState::Unmeasured {
            return act(Step::MeasureChecks, "no verdict on the delivered commit");
        }
        match c.state {
            ChecksState::Running => return busy("checks are running"),
            ChecksState::FailInfra => {
                if c.attempt >= MAX_CI_ATTEMPTS {
                    return person(format!("CI failed for a machine reason {} times on this commit", c.attempt));
                }
                return act_at(Step::RerunCi, "CI failed for a reason outside the code", c.attempt);
            }
            ChecksState::Fail => return act(Step::Bounce, "checks are red on the delivered commit"),
            ChecksState::Pass | ChecksState::Unmeasured => {}
        }
    }

    if f.policy.review_required {
        let r = match &f.review {
            Err(why) => return unread("the review", why),
            Ok(r) => r,
        };
        if !same_commit(r.commit.as_deref(), commit) || r.state == ReviewState::None {
            return act(Step::Review, "no review of the delivered commit");
        }
        match r.state {
            ReviewState::Running => return busy("the review is running"),
            ReviewState::Reject => return act(Step::Bounce, "the review rejected the delivery"),
            ReviewState::Pass | ReviewState::None => {}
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

fn from<T>(fact: &Result<T, String>, read: impl FnOnce(&T) -> EffectState) -> EffectState {
    fact.as_ref().map_or(EffectState::Unknown, read)
}

/// Is the effect of `key` already in the state? Asked before redoing anything
/// after a restart (KANBAN-RECON-02).
pub fn effect_state(key: &ActionKey, f: &CardFacts) -> EffectState {
    use EffectState::{Absent, InFlight, Present, Unknown};
    let closed = f.status == "done" || f.archived;
    // Sent back, another commit, or closed: a step on a delivery either happened or is moot.
    let moved = closed
        || f.status != "review"
        || (!key.commit.is_empty() && f.commit.is_some() && !same_commit(f.commit.as_deref(), Some(&key.commit)));
    let here = |present: bool| if present { Present } else { Absent };

    match key.step {
        Step::StartAgent => {
            if closed || f.status == "review" || f.round > key.round {
                return Present;
            }
            from(&f.turn_live, |live| if *live { InFlight } else { Absent })
        }
        Step::MeasureChecks => {
            if moved {
                return Present;
            }
            from(&f.checks, |c| {
                if !same_commit(c.commit.as_deref(), Some(&key.commit)) || c.state == ChecksState::Unmeasured {
                    return Absent;
                }
                if c.state == ChecksState::Running { InFlight } else { Present }
            })
        }
        Step::Review => {
            if moved {
                return Present;
            }
            from(&f.review, |r| {
                if !same_commit(r.commit.as_deref(), Some(&key.commit)) || r.state == ReviewState::None {
                    return Absent;
                }
                if r.state == ReviewState::Running { InFlight } else { Present }
            })
        }
        Step::RerunCi => {
            if moved {
                return Present;
            }
            from(&f.checks, |c| {
                if c.state == ChecksState::Running {
                    return InFlight;
                }
                here(c.state == ChecksState::Pass || c.state == ChecksState::Fail || c.attempt > key.round)
            })
        }
        Step::Bounce => here(moved || f.round > key.round),
        Step::RebaseBase => {
            if moved {
                return Present;
            }
            from(&f.pr, |p| here(!p.behind))
        }
        Step::Merge => {
            if closed || f.status != "review" {
                return Present;
            }
            let (Ok(branch), Ok(pr), Ok(queued)) = (&f.branch, &f.pr, &f.land_queued) else { return Unknown };
            // The commit that was asked to merge, not whatever the card delivers now.
            if !moved && (branch.on_main || pr.state == PrState::Merged) {
                return Present;
            }
            if *queued {
                return InFlight;
            }
            here(moved)
        }
        Step::Close => here(closed),
    }
}
