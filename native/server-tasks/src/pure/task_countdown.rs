//! `shared/task-countdown.ts`, the estimate the server computes. The countdown
//! drawn from it and the weight of a session are the client's business.

use serde::Serialize;

pub const MIN_ESTIMATE_SAMPLES: usize = 5;
pub const HISTORY_CAP: usize = 50;
pub const DEPARTURE_SHARE: f64 = 0.7;
pub const REVISION_SHARE: f64 = 0.8;
pub const CHECKPOINTS: [f64; 3] = [0.5, 0.75, 1.0];
const END_MARGIN: f64 = 1.25;

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EstimateBasis {
    pub departure_ms: f64,
    pub history_ms: Vec<f64>,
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

/// `done` is the working time of finished cards, newest first.
pub fn estimate_basis(done: &[f64]) -> Option<EstimateBasis> {
    let mut xs: Vec<f64> = done.iter().take(HISTORY_CAP).copied().filter(|n| n.is_finite() && *n > 0.0).collect();
    xs.sort_by(f64::total_cmp);
    (xs.len() >= MIN_ESTIMATE_SAMPLES).then(|| EstimateBasis { departure_ms: value_at(&xs, DEPARTURE_SHARE), history_ms: xs })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisedEstimate {
    pub total_ms: f64,
    /// The checkpoint that last raised the figure.
    pub revised_at: Option<f64>,
}

pub fn revised_estimate(basis: &EstimateBasis, elapsed_ms: f64) -> RevisedEstimate {
    let mut figure = basis.departure_ms;
    let mut revised_at = None;
    let mut at = 0.0;
    for _ in 0..256 {
        let Some(next) = CHECKPOINTS.into_iter().find(|f| f * figure > at) else { break };
        if next * figure > elapsed_ms {
            break;
        }
        at = next * figure;
        let lasted: Vec<f64> = basis.history_ms.iter().copied().filter(|x| *x > at).collect();
        let projected = if lasted.len() >= MIN_ESTIMATE_SAMPLES { value_at(&lasted, REVISION_SHARE) } else { 2.0 * at };
        let floor = if next == 1.0 { round(at * END_MARGIN) } else { figure };
        let raised = projected.max(floor);
        if raised > figure {
            figure = raised;
            revised_at = Some(next);
        }
    }
    RevisedEstimate { total_ms: figure, revised_at }
}
