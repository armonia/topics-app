//! `server/lib/session-rate.ts`: tokens per second from the growth of the
//! output counter over a declared window.

use indexmap::IndexMap;

pub const RATE_WINDOW_MS: i64 = 30_000;
pub const MIN_SPAN_MS: i64 = 3_000;
pub const BASELINE_SLACK_MS: i64 = 5_000;
const KEEP_SLACK_MS: i64 = 30_000;
const MAX_SAMPLES: usize = 64;

#[derive(Debug, Clone, Copy)]
pub struct RateSample {
    pub at: i64,
    pub out: f64,
}

/// `None` = not measurable; 0 = measured and nothing was produced.
pub fn output_rate(samples: &[RateSample], now: i64, window_ms: i64) -> Option<f64> {
    if samples.len() < 2 {
        return None;
    }
    let newest = *samples.last()?;
    let start = now - window_ms;
    if newest.at < start {
        return None;
    }
    let mut base = *samples.first()?;
    for s in samples {
        if s.at <= start {
            base = *s;
        } else {
            break;
        }
    }
    if base.at < start - BASELINE_SLACK_MS {
        base = samples.iter().find(|s| s.at >= start).copied().unwrap_or(newest);
    }
    let span = newest.at - base.at;
    if span < MIN_SPAN_MS {
        return None;
    }
    let delta = newest.out - base.out;
    (delta >= 0.0).then(|| delta / (span as f64 / 1000.0))
}

#[derive(Debug, Default)]
pub struct RateTracker {
    samples: IndexMap<String, Vec<RateSample>>,
    first: IndexMap<String, i64>,
    last_growth: IndexMap<String, i64>,
}

impl RateTracker {
    pub fn observe(&mut self, key: &str, output_tokens: f64, now: i64) {
        self.first.entry(key.to_string()).or_insert(now);
        let list = self.samples.entry(key.to_string()).or_default();
        if let Some(prev) = list.last().copied() {
            if output_tokens > prev.out {
                self.last_growth.insert(key.to_string(), now);
            }
            if output_tokens < prev.out {
                list.clear();
            }
        }
        list.push(RateSample { at: now, out: output_tokens });
        let cut = now - RATE_WINDOW_MS - KEEP_SLACK_MS;
        while list.len() > 2 && list[1].at <= cut {
            list.remove(0);
        }
        while list.len() > MAX_SAMPLES {
            list.remove(0);
        }
    }

    pub fn rate(&self, key: &str, now: i64) -> Option<f64> {
        output_rate(self.samples.get(key).map(Vec::as_slice).unwrap_or(&[]), now, RATE_WINDOW_MS)
    }

    pub fn first_seen(&self, key: &str) -> Option<i64> {
        self.first.get(key).copied()
    }

    pub fn grew_within(&self, key: &str, now: i64, ms: i64) -> bool {
        self.last_growth.get(key).is_some_and(|at| now - at <= ms)
    }

    /// Forgets the keys not observed since `before`.
    pub fn prune(&mut self, before: i64) {
        let gone: Vec<String> = self
            .samples
            .iter()
            .filter(|(_, list)| list.last().map_or(0, |s| s.at) < before)
            .map(|(k, _)| k.clone())
            .collect();
        for key in gone {
            self.samples.shift_remove(&key);
            self.first.shift_remove(&key);
            self.last_growth.shift_remove(&key);
        }
    }
}
