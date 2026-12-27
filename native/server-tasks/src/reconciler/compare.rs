//! Read-only comparison with today's code (`compare.ts`): it never asks the old
//! doors what they think, it watches what they DID to the card between two passes.

use serde::{Deserialize, Serialize};

use super::{same_commit, CardFacts, CardRecord, Decision, Divergence, DivergenceKind, Fact, LandState, PrState, Status, Step, TurnState};

/// Today's slowest sweep runs every 10 minutes: idle past this is a difference.
pub const IDLE_GRACE_MS: i64 = 15 * 60_000;

/// The part of the facts that today's doors change. An unread fact stays `None`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Observed {
    pub status: Status,
    pub commit: Option<String>,
    pub round: i64,
    pub turn: Option<TurnState>,
    pub checks: Option<String>,
    pub review: Option<String>,
    pub land: Option<LandState>,
    #[serde(rename = "onMain")]
    pub on_main: Option<bool>,
}

pub fn observe(f: &CardFacts) -> Observed {
    let text = |c: &Option<String>| c.clone().unwrap_or_default();
    Observed {
        status: f.status,
        commit: f.commit.clone(),
        round: f.round,
        turn: f.turn.known().copied(),
        checks: f.checks.known().map(|c| format!("{}:{}:{}", c.state.as_str(), text(&c.commit), c.attempt)),
        review: f.review.known().map(|r| format!("{}:{}", r.state.as_str(), text(&r.commit))),
        land: f.land.known().copied(),
        on_main: match (&f.branch, &f.pr) {
            (Fact::Known(b), Fact::Known(p)) => Some(b.on_main || p.state == PrState::Merged),
            _ => None,
        },
    }
}

/// The steps today's code visibly took between two observations.
pub fn today_steps(prev: &Observed, cur: &Observed) -> Vec<Step> {
    let mut out: Vec<Step> = Vec::new();
    let mut add = |step: Step| {
        if !out.contains(&step) {
            out.push(step);
        }
    };
    let open = |s: Status| matches!(s, Status::Todo | Status::InProgress);
    if prev.turn == Some(TurnState::None) && cur.turn == Some(TurnState::Live) {
        add(Step::StartAgent);
    }
    if prev.status == Status::Todo && cur.status == Status::InProgress {
        add(Step::StartAgent);
    }
    if prev.status == Status::Review && open(cur.status) {
        add(Step::Bounce);
    }
    if prev.status == Status::Review && cur.status == Status::Review {
        if let (Some(a), Some(b)) = (prev.commit.as_deref(), cur.commit.as_deref()) {
            if !a.is_empty() && !b.is_empty() && !same_commit(Some(a), Some(b)) {
                add(Step::RebaseBase);
            }
        }
    }
    if let (Some(a), Some(b)) = (&prev.checks, &cur.checks) {
        if a != b {
            let before = a.split(':').next().unwrap_or("");
            let after = b.split(':').next().unwrap_or("");
            if after != "unmeasured" {
                add(if before == "fail_infra" { Step::RerunCi } else { Step::MeasureChecks });
            }
        }
    }
    if let (Some(a), Some(b)) = (&prev.review, &cur.review) {
        if a != b && !b.starts_with("none") {
            add(Step::Review);
        }
    }
    if prev.land == Some(LandState::Idle) && cur.land == Some(LandState::Queued) {
        add(Step::Merge);
    }
    if prev.on_main == Some(false) && cur.on_main == Some(true) {
        add(Step::Merge);
    }
    if prev.status != Status::Done && cur.status == Status::Done {
        add(Step::Close);
    }
    out
}

fn describe(d: &Decision) -> &'static str {
    match d {
        Decision::Act { step, .. } => step.as_str(),
        Decision::Wait { .. } => "wait",
        Decision::Person { .. } => "person",
        Decision::None => "none",
    }
}

pub fn compare(prev: &CardRecord, cur: &CardFacts, now: i64) -> Vec<Divergence> {
    // Nothing was ever observed (the first read failed): nothing to compare with.
    let Ok(before) = serde_json::from_str::<Observed>(&prev.observed) else { return Vec::new() };
    let after = observe(cur);
    let mine = &prev.decision;
    let (commit, round) = match mine {
        Decision::Act { commit, round, .. } => (commit.clone(), *round),
        _ => (before.commit.clone().unwrap_or_default(), before.round),
    };
    let reason = match mine {
        Decision::Act { reason, .. } | Decision::Wait { reason, .. } | Decision::Person { reason, .. } => reason.clone(),
        Decision::None => String::new(),
    };
    let base = |kind: DivergenceKind, today: String| Divergence {
        card_id: cur.card_id.clone(),
        project_id: cur.project_id.clone(),
        kind,
        mine: describe(mine).into(),
        today,
        commit: commit.clone(),
        round,
        reason: reason.clone(),
    };
    let steps = today_steps(&before, &after);
    let wanted = match mine {
        Decision::Act { step, .. } => Some(*step),
        _ => None,
    };
    // A land both merges and closes: seeing either one confirms either decision.
    let lands = |s: Step| matches!(s, Step::Merge | Step::Close);
    let agreed = wanted.is_some_and(|w| steps.iter().any(|s| *s == w || (lands(*s) && lands(w))));
    let mut out = Vec::new();
    if !steps.is_empty() && !agreed {
        out.push(base(DivergenceKind::TodayActed, steps.iter().map(|s| s.as_str()).collect::<Vec<_>>().join("+")));
    }
    if steps.is_empty() && wanted.is_some() && now - prev.since >= IDLE_GRACE_MS {
        out.push(base(DivergenceKind::TodayIdle, "nothing".into()));
    }
    out
}
