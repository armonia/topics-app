//! The estimate a piece of work (a card, a sub-agent) leaves with:
//! `estimateBasis` of `shared/task-countdown.ts` and `estimatePlan` of
//! `shared/work-measure.ts`. Written once at departure, so it is computed in
//! one place for every table that stores it.

use serde::{Deserialize, Serialize};

pub const MIN_ESTIMATE_SAMPLES: usize = 5;
pub const HISTORY_CAP: usize = 50;
pub const DEPARTURE_SHARE: f64 = 0.7;
/// Where in the first estimate the work is checked, once.
pub const REVISE_AT: f64 = 0.75;
/// The revised figure is what this share of the closed work still running at that point stayed under.
pub const REVISION_SHARE: f64 = 0.8;

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EstimateBasis {
    pub departure_ms: f64,
    pub history_ms: Vec<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EstimatePlan {
    pub first_ms: f64,
    /// The work done at which the figure is raised; `None` = the history gives no reason to.
    pub revise_at_ms: Option<f64>,
    pub revised_ms: Option<f64>,
}

/// `Math.round`.
fn round(x: f64) -> f64 {
    let floor = x.floor();
    if x - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

/// `sorted` is not empty.
fn value_at(sorted: &[f64], p: f64) -> f64 {
    let i = p * (sorted.len() - 1) as f64;
    let lo = i.floor() as usize;
    let hi = (lo + 1).min(sorted.len() - 1);
    round(sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo as f64))
}

/// `done` is the working time of finished pieces, newest first.
pub fn estimate_basis(done: &[f64]) -> Option<EstimateBasis> {
    let mut xs: Vec<f64> = done.iter().take(HISTORY_CAP).copied().filter(|n| n.is_finite() && *n > 0.0).collect();
    xs.sort_by(f64::total_cmp);
    (xs.len() >= MIN_ESTIMATE_SAMPLES).then(|| EstimateBasis { departure_ms: value_at(&xs, DEPARTURE_SHARE), history_ms: xs })
}

pub fn estimate_plan(basis: &EstimateBasis) -> EstimatePlan {
    let first_ms = basis.departure_ms;
    let at = round(first_ms * REVISE_AT);
    let lasted: Vec<f64> = basis.history_ms.iter().copied().filter(|ms| *ms > at).collect();
    // Too few to read from: the time left is taken equal to the time spent (Gott's delta-t argument).
    let revised = if lasted.len() >= MIN_ESTIMATE_SAMPLES { value_at(&lasted, REVISION_SHARE) } else { 2.0 * at };
    if revised > first_ms {
        EstimatePlan { first_ms, revise_at_ms: Some(at), revised_ms: Some(revised) }
    } else {
        EstimatePlan { first_ms, revise_at_ms: None, revised_ms: None }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn five_samples_make_a_basis_and_one_revision() {
        assert!(estimate_basis(&[1.0, 2.0, 3.0, 4.0]).is_none());
        let basis = estimate_basis(&[100.0, 200.0, 300.0, 400.0, 500.0]).expect("basis");
        assert_eq!(basis.departure_ms, 380.0);
        // Two cards lasted past 285: too few to read from, so twice the time spent.
        assert_eq!(estimate_plan(&basis), EstimatePlan { first_ms: 380.0, revise_at_ms: Some(285.0), revised_ms: Some(570.0) });
    }

    #[test]
    fn a_history_that_gives_no_reason_keeps_one_figure() {
        let basis = estimate_basis(&[1000.0; 8]).expect("basis");
        assert_eq!(estimate_plan(&basis), EstimatePlan { first_ms: 1000.0, revise_at_ms: None, revised_ms: None });
    }
}
