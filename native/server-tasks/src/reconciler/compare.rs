//! Read-only comparison with today's code: it never asks the old doors what they
//! think, it watches what they DID to the card between two passes.

use serde::{Deserialize, Serialize};

use super::ledger::{CardRecord, Divergence};
use super::{same_commit, CardFacts, Decision, PrState, Step};

/// Today's slowest sweep runs every 10 minutes: idle past this is a difference.
pub const IDLE_GRACE_MS: i64 = 15 * 60_000;

/// The part of the facts that today's doors change. An unread fact stays null.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Observed {
    pub status: String,
    pub commit: Option<String>,
    pub round: i64,
    pub turn: Option<String>,
    pub checks: Option<String>,
    pub review: Option<String>,
    pub land: Option<String>,
    pub on_main: Option<bool>,
}

pub fn observe(f: &CardFacts) -> Observed {
    let word = |yes: bool, a: &str, b: &str| if yes { a.to_string() } else { b.to_string() };
    Observed {
        status: f.status.clone(),
        commit: f.commit.clone(),
        round: f.round,
        turn: f.turn_live.as_ref().ok().map(|live| word(*live, "live", "none")),
        checks: f.checks.as_ref().ok().map(|c| format!("{}:{}:{}", c.state.as_str(), c.commit.as_deref().unwrap_or(""), c.attempt)),
        review: f.review.as_ref().ok().map(|r| format!("{}:{}", r.state.as_str(), r.commit.as_deref().unwrap_or(""))),
        land: f.land_queued.as_ref().ok().map(|queued| word(*queued, "queued", "idle")),
        on_main: match (&f.branch, &f.pr) {
            (Ok(branch), Ok(pr)) => Some(branch.on_main || pr.state == PrState::Merged),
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
    let open = |s: &str| s == "todo" || s == "in_progress";
    let is = |v: &Option<String>, w: &str| v.as_deref() == Some(w);
    if is(&prev.turn, "none") && is(&cur.turn, "live") {
        add(Step::StartAgent);
    }
    if prev.status == "todo" && cur.status == "in_progress" {
        add(Step::StartAgent);
    }
    if prev.status == "review" && open(&cur.status) {
        add(Step::Bounce);
    }
    if prev.status == "review"
        && cur.status == "review"
        && prev.commit.is_some()
        && cur.commit.is_some()
        && !same_commit(prev.commit.as_deref(), cur.commit.as_deref())
    {
        add(Step::RebaseBase);
    }
    if let (Some(before), Some(after)) = (&prev.checks, &cur.checks) {
        if before != after && !after.starts_with("unmeasured:") {
            add(if before.starts_with("fail_infra:") { Step::RerunCi } else { Step::MeasureChecks });
        }
    }
    if let (Some(before), Some(after)) = (&prev.review, &cur.review) {
        if before != after && !after.starts_with("none") {
            add(Step::Review);
        }
    }
    if is(&prev.land, "idle") && is(&cur.land, "queued") {
        add(Step::Merge);
    }
    if prev.on_main == Some(false) && cur.on_main == Some(true) {
        add(Step::Merge);
    }
    if prev.status != "done" && cur.status == "done" {
        add(Step::Close);
    }
    out
}

pub fn compare(prev: &CardRecord, cur: &CardFacts, now: i64) -> Vec<Divergence> {
    let Ok(before) = serde_json::from_str::<Observed>(&prev.observed) else { return Vec::new() };
    // Nothing was ever observed (the first read failed): nothing to compare with.
    if before.status.is_empty() {
        return Vec::new();
    }
    let after = observe(cur);
    let mine = &prev.decision;
    let wanted = match mine {
        Decision::Act { step, .. } => Some(*step),
        _ => None,
    };
    let base = |kind: &str, today: String| {
        let (commit, round) = match mine {
            Decision::Act { commit, round, .. } => (commit.clone(), *round),
            _ => (before.commit.clone().unwrap_or_default(), before.round),
        };
        Divergence {
            card_id: cur.card_id.clone(),
            project_id: cur.project_id.clone(),
            kind: kind.into(),
            mine: wanted.map_or_else(|| mine.kind().to_string(), |s| s.as_str().to_string()),
            today,
            commit,
            round,
            reason: match mine {
                Decision::Act { reason, .. } | Decision::Wait { reason, .. } | Decision::Person { reason, .. } => reason.clone(),
                Decision::None => String::new(),
            },
        }
    };
    let steps = today_steps(&before, &after);
    // A land both merges and closes: seeing either one confirms either decision.
    let lands = |s: Step| s == Step::Merge || s == Step::Close;
    let agreed = wanted.is_some_and(|w| steps.iter().any(|s| *s == w || (lands(*s) && lands(w))));
    let mut out = Vec::new();
    if !steps.is_empty() && !agreed {
        out.push(base("today_acted", steps.iter().map(|s| s.as_str()).collect::<Vec<_>>().join("+")));
    }
    if steps.is_empty() && wanted.is_some() && now - prev.since >= IDLE_GRACE_MS {
        out.push(base("today_idle", "nothing".into()));
    }
    out
}
