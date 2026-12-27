//! `shared/work-measure.ts`, the half the server computes: the plan a piece of
//! work leaves with. Time against it is read by the client.

use serde::Serialize;

use super::task_countdown::{round, value_at, EstimateBasis, MIN_ESTIMATE_SAMPLES};

/// Where in the first estimate the card is checked, once.
const REVISE_AT: f64 = 0.75;
/// The revised figure is what this share of the cards still at work stayed under.
pub const REVISION_SHARE: f64 = 0.8;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EstimatePlan {
    pub first_ms: f64,
    /// The work done at which the figure is raised; `None` = no reason to.
    pub revise_at_ms: Option<f64>,
    pub revised_ms: Option<f64>,
}

pub fn estimate_plan(basis: &EstimateBasis) -> EstimatePlan {
    let first_ms = basis.departure_ms;
    let at = round(first_ms * REVISE_AT);
    let lasted: Vec<f64> = basis.history_ms.iter().copied().filter(|ms| *ms > at).collect();
    // Too few to read from: the time left is taken equal to the time spent.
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
    use crate::pure::task_countdown::estimate_basis;

    fn plan_of(minutes: &[f64]) -> EstimatePlan {
        estimate_plan(&estimate_basis(&minutes.iter().map(|m| m * 60_000.0).collect::<Vec<_>>()).unwrap())
    }

    #[test]
    fn with_too_few_longer_cards_the_time_left_equals_the_time_spent() {
        // 1..=5 minutes: departure 3.8m, checked at 2.85m, only three lasted longer.
        let plan = plan_of(&[1.0, 2.0, 3.0, 4.0, 5.0]);
        assert_eq!(plan.first_ms, 228_000.0);
        assert_eq!(plan.revise_at_ms, Some(171_000.0));
        assert_eq!(plan.revised_ms, Some(342_000.0));
    }

    #[test]
    fn a_revision_that_would_not_raise_the_figure_is_not_planned() {
        // Every card took the same time: those still at work end where the figure already is.
        let plan = plan_of(&[10.0; 8]);
        assert_eq!((plan.first_ms, plan.revise_at_ms, plan.revised_ms), (600_000.0, None, None));
    }
}
