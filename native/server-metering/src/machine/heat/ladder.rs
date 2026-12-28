//! The rules of the heat ladder: when a computer is hot, and which remedy is due.
//! Pure: readings come in, a level goes out.

/// CPU, GPU and load are judged on the mean of this last stretch.
pub const AVERAGE_MS: i64 = 30_000;
const CPU_ON_PCT: f64 = 85.0;
const CPU_OFF_PCT: f64 = 70.0;
/// A busy GPU heats too: with it, a CPU above the off threshold already counts.
const GPU_BUSY_PCT: f64 = 40.0;
const LOAD_ON_PER_CORE: f64 = 2.0;
const LOAD_OFF_PER_CORE: f64 = 1.5;
/// Topics' own work taking this share of the machine: things may wait for it.
const OWN_SHARE_PCT: f64 = 20.0;
/// They stop only once it has stayed under this lower share for the hold.
const OWN_SHARE_OFF_PCT: f64 = 10.0;
const OWN_SHARE_HOLD_MS: i64 = 2 * 60_000;
/// Load must last this long before anything is done.
const ON_AFTER_MS: i64 = 60_000;
/// And stay low this long before anything is undone.
const OFF_AFTER_MS: i64 = 2 * 60_000;
const ESCALATE_EVERY_MS: i64 = 10_000;
const RELEASE_EVERY_MS: i64 = 30_000;
/// Jobs resumed per reading.
pub const RESUME_PER_TICK: usize = 2;
/// No job stays paused longer than this; after it, it is left alone.
pub const MAX_PAUSE_MS: i64 = 10 * 60_000;
/// Remedies not enough for this long: tell the owner, once.
pub const STUCK_AFTER_MS: i64 = 10 * 60_000;

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct HeatSample {
    /// Whole-machine CPU, 0-100.
    pub cpu_pct: Option<f64>,
    /// GPU utilisation, 0-100.
    pub gpu_pct: Option<f64>,
    /// macOS thermal state: 0 nominal, 1 fair, 2 serious, 3 critical.
    pub thermal: Option<f64>,
    /// 1-minute load divided by the cores.
    pub load_per_core: Option<f64>,
    /// Sustained swap.
    pub memory_pressure: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Hot,
    Cool,
    /// In the band between the two thresholds: what is there is held.
    Between,
}

pub fn judge_heat(s: &HeatSample) -> Verdict {
    let cpu = s.cpu_pct.unwrap_or(0.0);
    let load = s.load_per_core.unwrap_or(0.0);
    let hot = cpu > CPU_ON_PCT
        || (cpu >= CPU_OFF_PCT && s.gpu_pct.unwrap_or(0.0) >= GPU_BUSY_PCT)
        || s.thermal.unwrap_or(0.0) >= 2.0
        || load >= LOAD_ON_PER_CORE
        || s.memory_pressure;
    if hot {
        Verdict::Hot
    } else if s.cpu_pct.is_some() && cpu < CPU_OFF_PCT && load < LOAD_OFF_PER_CORE {
        Verdict::Cool
    } else {
        Verdict::Between
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct HeatState {
    pub level: u8,
    pub since: Option<i64>,
    pub hot_since: Option<i64>,
    pub cool_since: Option<i64>,
    pub moved_at: i64,
}

/// `ceiling` is the highest level that makes sense now; what is above it is lifted at once.
pub fn step_heat(state: HeatState, verdict: Verdict, now: i64, ceiling: u8) -> HeatState {
    let hot_since = (verdict == Verdict::Hot).then(|| state.hot_since.unwrap_or(now));
    let cool_since = (verdict == Verdict::Cool).then(|| state.cool_since.unwrap_or(now));
    let HeatState { mut level, mut since, mut moved_at, .. } = state;
    if level > ceiling {
        level = ceiling;
        moved_at = now;
    }
    if let Some(hot) = hot_since {
        let due = if level == 0 { now - hot >= ON_AFTER_MS } else { level < ceiling && now - moved_at >= ESCALATE_EVERY_MS };
        if due {
            level += 1;
            moved_at = now;
            since = since.or(Some(now));
        }
    } else if cool_since.is_some_and(|cool| level > 0 && now - cool >= OFF_AFTER_MS && now - moved_at >= RELEASE_EVERY_MS) {
        level -= 1;
        moved_at = now;
        if level == 0 {
            since = None;
        }
    }
    HeatState { level, since, hot_since, cool_since, moved_at }
}

/// The mean of the last readings; thermal state and swap are already steady.
#[derive(Default)]
pub struct HeatAverage(Vec<(i64, HeatSample, f64)>);

fn mean(values: impl Iterator<Item = Option<f64>>) -> Option<f64> {
    let (sum, n) = values.flatten().fold((0.0, 0u32), |(sum, n), v| (sum + v, n + 1));
    (n > 0).then(|| sum / f64::from(n))
}

impl HeatAverage {
    pub fn add(&mut self, sample: HeatSample, own_pct: f64, at: i64) -> (HeatSample, f64) {
        self.0.retain(|k| at - k.0 < AVERAGE_MS);
        self.0.push((at, sample, own_pct));
        let of = |read: fn(&HeatSample) -> Option<f64>| mean(self.0.iter().map(|k| read(&k.1)));
        let averaged = HeatSample { cpu_pct: of(|s| s.cpu_pct), gpu_pct: of(|s| s.gpu_pct), load_per_core: of(|s| s.load_per_core), ..sample };
        (averaged, mean(self.0.iter().map(|k| Some(k.2))).unwrap_or(0.0))
    }
}

/// Whether Topics' own load is worth making things wait for.
#[derive(Default)]
pub struct OwnShare {
    matters: bool,
    low_since: Option<i64>,
}

impl OwnShare {
    pub fn judge(&mut self, pct: f64, at: i64) -> bool {
        if pct >= OWN_SHARE_PCT {
            *self = OwnShare { matters: true, low_since: None };
        } else if pct >= OWN_SHARE_OFF_PCT {
            self.low_since = None;
        } else if self.matters && at - *self.low_since.get_or_insert(at) >= OWN_SHARE_HOLD_MS {
            *self = OwnShare::default();
        }
        self.matters
    }
}
