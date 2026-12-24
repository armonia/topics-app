//! `shared/task-countdown.ts`, the estimate the server computes. The countdown
//! drawn from it and the weight of a session are the client's business.

use serde::Serialize;

pub const MIN_ESTIMATE_SAMPLES: usize = 5;
pub const HISTORY_CAP: usize = 50;
pub const DEPARTURE_SHARE: f64 = 0.7;
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EstimateBasis {
    pub departure_ms: f64,
    pub history_ms: Vec<f64>,
}

/// `Math.round`.
pub(crate) fn round(x: f64) -> f64 {
    let floor = x.floor();
    if x - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

/// The value a share `p` of a sorted list stays under; `sorted` is not empty.
pub fn value_at(sorted: &[f64], p: f64) -> f64 {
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
