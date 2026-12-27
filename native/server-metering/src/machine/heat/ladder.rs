//! The thresholds and the ladder of `server/services/machine-heat.ts`, pure.

/// Whole-machine readings of one beat.
#[derive(Debug, Clone, Copy, Default)]
pub struct HeatSample {
    /// Whole-machine CPU, 0-100.
    pub cpu_pct: Option<f64>,
    /// GPU utilisation, 0-100.
    pub gpu_pct: Option<f64>,
    /// macOS thermal state: 0 nominal to 3 critical.
    pub thermal: Option<f64>,
    /// 1-minute load divided by the cores.
    pub load_per_core: Option<f64>,
    /// Sustained swap.
    pub memory_pressure: bool,
}

pub const CPU_ON_PCT: f64 = 85.0;
pub const CPU_OFF_PCT: f64 = 70.0;
pub const GPU_BUSY_PCT: f64 = 40.0;
pub const LOAD_ON_PER_CORE: f64 = 2.0;
pub const LOAD_OFF_PER_CORE: f64 = 1.5;
pub const AVERAGE_MS: i64 = 30_000;
pub const OWN_SHARE_PCT: f64 = 20.0;
pub const OWN_SHARE_OFF_PCT: f64 = 10.0;
pub const OWN_SHARE_HOLD_MS: i64 = 2 * 60_000;
pub const ON_AFTER_MS: i64 = 60_000;
pub const OFF_AFTER_MS: i64 = 2 * 60_000;
pub const ESCALATE_EVERY_MS: i64 = 10_000;
pub const RELEASE_EVERY_MS: i64 = 30_000;
pub const RESUME_PER_TICK: usize = 2;
pub const MAX_PAUSE_MS: i64 = 15 * 60_000;
pub const STUCK_AFTER_MS: i64 = 10 * 60_000;

/// Hot, cool, or in the band between the two thresholds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Hot,
    Cool,
    Between,
}

pub fn judge(s: &HeatSample) -> Verdict {
    let cpu = s.cpu_pct.unwrap_or(0.0);
    let load = s.load_per_core.unwrap_or(0.0);
    if cpu > CPU_ON_PCT
        || (cpu >= CPU_OFF_PCT && s.gpu_pct.unwrap_or(0.0) >= GPU_BUSY_PCT)
        || s.thermal.unwrap_or(0.0) >= 2.0
        || load >= LOAD_ON_PER_CORE
        || s.memory_pressure
    {
        return Verdict::Hot;
    }
    if s.cpu_pct.is_some() && cpu < CPU_OFF_PCT && load < LOAD_OFF_PER_CORE {
        Verdict::Cool
    } else {
        Verdict::Between
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct LadderState {
    pub level: u8,
    pub since: Option<i64>,
    pub hot_since: Option<i64>,
    pub cool_since: Option<i64>,
    pub moved_at: i64,
}

/// `ceiling` is the highest level that makes sense now; what is above it is lifted at once.
pub fn step(state: LadderState, verdict: Verdict, now: i64, ceiling: u8) -> LadderState {
    let hot_since = (verdict == Verdict::Hot).then(|| state.hot_since.unwrap_or(now));
    let cool_since = (verdict == Verdict::Cool).then(|| state.cool_since.unwrap_or(now));
    let LadderState { mut level, mut since, mut moved_at, .. } = state;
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
    LadderState { level, since, hot_since, cool_since, moved_at }
}

/// The mean of the readings of the last [`AVERAGE_MS`]; thermal state and swap are already steady.
#[derive(Default)]
pub struct Average(Vec<(i64, HeatSample, f64)>);

impl Average {
    pub fn add(&mut self, sample: HeatSample, own_pct: f64, at: i64) -> (HeatSample, f64) {
        self.0.retain(|(then, ..)| at - then < AVERAGE_MS);
        self.0.push((at, sample, own_pct));
        let mean = |pick: fn(&HeatSample) -> Option<f64>| {
            let known: Vec<f64> = self.0.iter().filter_map(|(_, s, _)| pick(s)).collect();
            (!known.is_empty()).then(|| known.iter().sum::<f64>() / known.len() as f64)
        };
        let meaned = HeatSample { cpu_pct: mean(|s| s.cpu_pct), gpu_pct: mean(|s| s.gpu_pct), load_per_core: mean(|s| s.load_per_core), ..sample };
        (meaned, self.0.iter().map(|k| k.2).sum::<f64>() / self.0.len() as f64)
    }

    pub fn clear(&mut self) {
        self.0.clear();
    }
}

/// Whether Topics' own load is worth making things wait for, with hysteresis.
#[derive(Default)]
pub struct OwnShare {
    matters: bool,
    low_since: Option<i64>,
}

impl OwnShare {
    pub fn judge(&mut self, pct: f64, at: i64) -> bool {
        if pct >= OWN_SHARE_PCT {
            (self.matters, self.low_since) = (true, None);
        } else if pct >= OWN_SHARE_OFF_PCT {
            self.low_since = None;
        } else if self.matters && at - *self.low_since.get_or_insert(at) >= OWN_SHARE_HOLD_MS {
            (self.matters, self.low_since) = (false, None);
        }
        self.matters
    }

    pub fn clear(&mut self) {
        *self = OwnShare::default();
    }
}
