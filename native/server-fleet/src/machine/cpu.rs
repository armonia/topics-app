//! Cores (`machine-cores.ts`) and how busy the whole machine is (`machine-cpu.ts`).

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};

use super::health::js_round;
use super::security::Clock;

static BEST: AtomicUsize = AtomicUsize::new(0);

/// Never goes down: a machine does not lose cores, a short reading is wrong.
pub fn record_cores(read: usize) -> usize {
    BEST.fetch_max(read, Ordering::Relaxed).max(read).max(1)
}

pub fn machine_cores() -> usize {
    record_cores(std::thread::available_parallelism().map(|n| n.get()).unwrap_or(0))
}

/// The counters of one core, any unit.
#[derive(Debug, Clone, Copy, Default, Deserialize)]
pub struct CoreTimes {
    pub user: f64,
    pub nice: f64,
    pub sys: f64,
    pub irq: f64,
    pub idle: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct CpuTicks {
    pub busy: f64,
    pub total: f64,
}

/// `None` for an empty list.
pub fn sum_ticks(cpus: &[CoreTimes]) -> Option<CpuTicks> {
    let (mut busy, mut total) = (0.0, 0.0);
    for c in cpus {
        let b = c.user + c.nice + c.sys + c.irq;
        busy += b;
        total += b + c.idle;
    }
    (total > 0.0).then_some(CpuTicks { busy, total })
}

/// `None` when the pair says nothing: no elapsed ticks, or counters gone back.
pub fn busy_pct_between(prev: Option<CpuTicks>, next: Option<CpuTicks>) -> Option<f64> {
    let (prev, next) = (prev?, next?);
    let (total, busy) = (next.total - prev.total, next.busy - prev.busy);
    if total.partial_cmp(&0.0) != Some(std::cmp::Ordering::Greater) || busy < 0.0 {
        return None;
    }
    Some(js_round((busy / total * 100.0).clamp(0.0, 100.0)))
}

/// Closer readings are not compared: one busy tick would read as 100%.
pub const MIN_SPAN_MS: i64 = 1_000;

fn clamp_pct(p: Option<f64>) -> Option<f64> {
    p.filter(|p| p.is_finite()).map(|p| js_round(p.clamp(0.0, 100.0)))
}

#[derive(Default)]
struct Seen {
    base: Option<(CpuTicks, i64, usize)>,
    last: Option<f64>,
}

/// Remembers the previous reading, so the figure covers the last interval.
pub struct CpuSampler {
    read: Box<dyn Fn() -> Option<Vec<CoreTimes>> + Send + Sync>,
    now: Clock,
    seen: Mutex<Seen>,
}

impl CpuSampler {
    pub fn new(read: impl Fn() -> Option<Vec<CoreTimes>> + Send + Sync + 'static, now: Clock) -> Self {
        Self { read: Box::new(read), now, seen: Mutex::default() }
    }

    pub fn sample(&self, fallback: Option<f64>) -> Option<f64> {
        let cpus = (self.read)().unwrap_or_default();
        let ticks = sum_ticks(&cpus);
        let at = (self.now)();
        let mut seen = self.seen.lock().unwrap_or_else(|p| p.into_inner());
        let last = seen.last;
        let Some(ticks) = ticks else { return last.or_else(|| clamp_pct(fallback)) };
        let cores = cpus.len();
        // A reading with another core count is not comparable with the base.
        let Some((base, base_at, _)) = seen.base.filter(|b| b.2 == cores) else {
            seen.base = Some((ticks, at, cores));
            return last.or_else(|| clamp_pct(fallback));
        };
        if at - base_at < MIN_SPAN_MS {
            return last.or_else(|| clamp_pct(fallback));
        }
        seen.base = Some((ticks, at, cores));
        match busy_pct_between(Some(base), Some(ticks)) {
            Some(pct) => {
                seen.last = Some(pct);
                Some(pct)
            }
            None => last.or_else(|| clamp_pct(fallback)),
        }
    }
}

/// The process-wide sampler the capacity reading uses.
pub fn machine_cpu_pct(fallback: Option<f64>) -> Option<f64> {
    static SAMPLER: OnceLock<CpuSampler> = OnceLock::new();
    SAMPLER.get_or_init(|| CpuSampler::new(super::host::cpu_times, Arc::new(topics_server_core::js::now_ms))).sample(fallback)
}
