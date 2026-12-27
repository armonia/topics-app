//! The pure numbers of a forecast (`shared/plan-forecast.ts`): the pace of the
//! closures, the date at 90% and the small statistics.

use serde_json::{json, Value};

pub(super) const HOUR_MS: f64 = 3_600_000.0;
/// The pace is read from the closures of the last four days, in blocks of four hours.
const PACE_WINDOW_MS: f64 = 4.0 * 86_400_000.0;
const PACE_BLOCK_MS: f64 = 4.0 * HOUR_MS;
const CONFIDENCE: f64 = 0.9;
/// Past six months there is no date to give.
const HORIZON_BLOCKS: usize = 180 * 6;

/// Blocks until `remaining` cards are closed, at 90%, each future block closing
/// as many as one of the past ones drawn at random, convolved exactly.
fn blocks_at_90(past: &[u32], remaining: usize) -> Option<usize> {
    if remaining == 0 {
        return Some(0);
    }
    if !past.iter().any(|&n| n > 0) {
        return None;
    }
    // In order of first appearance: the order of the sums decides the last bits.
    let mut steps: Vec<(u32, f64)> = Vec::new();
    for &n in past {
        let part = 1.0 / past.len() as f64;
        match steps.iter_mut().find(|s| s.0 == n) {
            Some(step) => step.1 += part,
            None => steps.push((n, part)),
        }
    }
    let (mut open, mut next) = (vec![0.0f64; remaining], vec![0.0f64; remaining]);
    open[0] = 1.0;
    let mut reached = 0.0;
    for block in 1..=HORIZON_BLOCKS {
        next.fill(0.0);
        for (j, &p) in open.iter().enumerate() {
            if p == 0.0 {
                continue;
            }
            for &(n, q) in &steps {
                match next.get_mut(j + n as usize) {
                    Some(slot) => *slot += p * q,
                    None => reached += p * q,
                }
            }
        }
        if reached >= CONFIDENCE - 1e-9 {
            return Some(block);
        }
        std::mem::swap(&mut open, &mut next);
    }
    None
}

fn in_pace_window(at: f64, now: f64) -> bool {
    at <= now && now - at < PACE_WINDOW_MS
}

/// Is the history long enough for the estimate of today to be kept as the first one?
pub(super) fn enough_for_first_eta(closed: &[f64], remaining: usize, now: f64) -> bool {
    let recent: Vec<f64> = closed.iter().copied().filter(|&at| in_pace_window(at, now)).collect();
    recent.iter().any(|at| now - at >= 86_400_000.0) && recent.len() >= remaining.clamp(3, 10)
}

pub(super) fn eta_90(closed: &[f64], remaining: usize, now: f64) -> Option<f64> {
    let mut blocks = vec![0u32; (PACE_WINDOW_MS / PACE_BLOCK_MS) as usize];
    for &at in closed.iter().filter(|&&at| in_pace_window(at, now)) {
        blocks[((now - at) / PACE_BLOCK_MS) as usize] += 1;
    }
    blocks_at_90(&blocks, remaining).filter(|&k| k > 0).map(|k| now + k as f64 * PACE_BLOCK_MS)
}

/// A JavaScript number: an integral one is written without a fraction.
pub(super) fn number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9e15 {
        json!(n as i64)
    } else {
        json!(n)
    }
}

/// `Math.round(x * 10) / 10`.
pub(super) fn tenth(x: f64) -> f64 {
    (x * 10.0 + 0.5).floor() / 10.0
}

pub(super) fn median(mut list: Vec<f64>) -> Value {
    if list.is_empty() {
        return Value::Null;
    }
    list.sort_by(f64::total_cmp);
    let mid = list.len() / 2;
    let value = if list.len() % 2 == 1 { list[mid] } else { (list[mid - 1] + list[mid]) / 2.0 };
    number(tenth(value))
}

#[cfg(test)]
mod tests {
    use super::{blocks_at_90, eta_90};

    #[test]
    fn a_steady_pace_gives_the_same_date_and_no_pace_gives_none() {
        assert_eq!(blocks_at_90(&[1, 1, 1], 4), Some(4));
        assert_eq!(blocks_at_90(&[0, 0], 1), None);
        assert_eq!(blocks_at_90(&[0, 0], 0), Some(0));
        assert_eq!(eta_90(&[], 2, 1.0e12), None);
    }
}
