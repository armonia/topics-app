//! The date of `shared/plan-forecast.ts`: when the cards still open would all be
//! closed, with 90% confidence, from the closures seen so far.

use std::collections::BTreeMap;

pub const PACE_WINDOW_MS: i64 = 4 * 86_400_000;
pub const PACE_BLOCK_MS: i64 = 4 * 3_600_000;
const CONFIDENCE: f64 = 0.9;
/// Past six months there is no date to give.
const HORIZON_BLOCKS: usize = 180 * 6;

/// How many blocks until `remaining` cards are closed, at 90%. Each future block
/// closes as many cards as one of the past blocks, drawn at random. `None` =
/// nothing closed in the window, or past the horizon.
pub fn blocks_at_90(past_blocks: &[u32], remaining: usize) -> Option<usize> {
    if remaining == 0 {
        return Some(0);
    }
    if !past_blocks.iter().any(|n| *n > 0) {
        return None;
    }
    let mut share: BTreeMap<u32, f64> = BTreeMap::new();
    for n in past_blocks {
        *share.entry(*n).or_default() += 1.0 / past_blocks.len() as f64;
    }
    // open[j] = probability of exactly j closed so far.
    let mut open = vec![0.0_f64; remaining];
    let mut next = vec![0.0_f64; remaining];
    open[0] = 1.0;
    let mut reached = 0.0;
    for block in 1..=HORIZON_BLOCKS {
        next.iter_mut().for_each(|p| *p = 0.0);
        for (j, p) in open.iter().enumerate().filter(|(_, p)| **p != 0.0) {
            for (n, q) in &share {
                match next.get_mut(j + *n as usize) {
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

/// The date `remaining` cards are closed by, from the closure times seen so far.
pub fn eta90_of(closed_at_ms: &[i64], remaining: usize, now_ms: i64) -> Option<i64> {
    let mut blocks = vec![0_u32; (PACE_WINDOW_MS / PACE_BLOCK_MS) as usize];
    for at in closed_at_ms.iter().filter(|at| **at <= now_ms && now_ms - **at < PACE_WINDOW_MS) {
        blocks[((now_ms - at) / PACE_BLOCK_MS) as usize] += 1;
    }
    blocks_at_90(&blocks, remaining).filter(|k| *k > 0).map(|k| now_ms + k as i64 * PACE_BLOCK_MS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_steady_pace_gives_a_date_and_no_closure_gives_none() {
        // One card in every block: ten cards take exactly ten blocks.
        assert_eq!(blocks_at_90(&[1; 24], 10), Some(10));
        assert_eq!(blocks_at_90(&[0; 24], 3), None);
        assert_eq!(blocks_at_90(&[0, 1], 0), Some(0));
        let now = 1_000 * PACE_BLOCK_MS;
        let closed: Vec<i64> = (0..24).map(|b| now - b * PACE_BLOCK_MS - 1).collect();
        assert_eq!(eta90_of(&closed, 2, now), Some(now + 2 * PACE_BLOCK_MS));
        assert_eq!(eta90_of(&[], 2, now), None);
    }
}
