//! `services/mac-memory-pressure-gate.ts`, `shared/memory-gate-settings.ts` and
//! `shared/checks-memory-floor.ts`.

use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::ports::MemSample;

pub const DEFAULT_MEM_GATE_PRESSURE_LEVEL: f64 = 2.0;
pub const MEM_GATE_PRESSURE_LEVEL_RANGE: (i64, i64) = (2, 5);
pub const DEFAULT_MEM_GATE_FREE_MB: f64 = 1024.0;
pub const MEM_GATE_FREE_MB_RANGE: (i64, i64) = (0, 65536);
pub const DEFAULT_MEM_GATE_COMPRESSOR_PCT: f64 = 20.0;
pub const MEM_GATE_COMPRESSOR_PCT_RANGE: (i64, i64) = (1, 100);
pub const DEFAULT_MEM_GATE_SWAP_GROWTH_MB: f64 = 1024.0;
pub const MEM_GATE_SWAP_GROWTH_MB_RANGE: (i64, i64) = (1, 65536);
pub const DEFAULT_MEM_GATE_SWAP_GROWTH_MIN: f64 = 15.0;
pub const MEM_GATE_SWAP_GROWTH_MIN_RANGE: (i64, i64) = (1, 60);

pub const CHECKS_MEM_FLOOR_MIN_GB: f64 = 0.0;
pub const CHECKS_MEM_FLOOR_MAX_GB: f64 = 16.0;
pub const CHECKS_MEM_FLOOR_DEFAULT_GB: f64 = 3.0;

/// The floor as applied: `written` is `checksMemFloorGB` when it is a number.
pub fn checks_mem_floor_gb(written: Option<f64>) -> f64 {
    match written.filter(|n| n.is_finite()) {
        Some(n) => crate::jsx::round(n.clamp(CHECKS_MEM_FLOOR_MIN_GB, CHECKS_MEM_FLOOR_MAX_GB)),
        None => CHECKS_MEM_FLOOR_DEFAULT_GB,
    }
}

pub fn checks_mem_floor_is_off(gb: f64) -> bool {
    gb <= 0.0
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PressureReading {
    pub platform: String,
    #[serde(rename = "swapUsedMB")]
    pub swap_used_mb: Option<f64>,
    #[serde(rename = "swapTotalMB")]
    pub swap_total_mb: Option<f64>,
    #[serde(rename = "swapGrowthMB")]
    pub swap_growth_mb: Option<f64>,
    pub compressor_pages: Option<f64>,
    pub page_size: Option<f64>,
    pub total_ram_bytes: Option<f64>,
    pub pressure_level: Option<f64>,
    #[serde(rename = "availMB")]
    pub avail_mb: Option<f64>,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PressureThresholds {
    pub pressure_level: f64,
    #[serde(rename = "freeMB")]
    pub free_mb: f64,
    pub compressor_pct: f64,
    #[serde(rename = "swapGrowthMB")]
    pub swap_growth_mb: f64,
    pub swap_growth_min: f64,
}

impl Default for PressureThresholds {
    fn default() -> Self {
        Self {
            pressure_level: DEFAULT_MEM_GATE_PRESSURE_LEVEL,
            free_mb: DEFAULT_MEM_GATE_FREE_MB,
            compressor_pct: DEFAULT_MEM_GATE_COMPRESSOR_PCT,
            swap_growth_mb: DEFAULT_MEM_GATE_SWAP_GROWTH_MB,
            swap_growth_min: DEFAULT_MEM_GATE_SWAP_GROWTH_MIN,
        }
    }
}

#[derive(Debug, PartialEq, Serialize)]
pub struct PressureVerdict {
    pub cause: &'static str,
    pub reason: String,
}

fn gb(n: f64) -> String {
    super::util::fixed1(n).replacen('.', ",", 1)
}

const TAIL: &str = "Non ammetto altre card finché non rientra. Niente è andato perso."; // allow-italian

/// Which of the three signs closes admissions, in Bun's order.
pub fn pressure_verdict(r: &PressureReading, t: &PressureThresholds) -> Option<PressureVerdict> {
    if r.platform != "darwin" {
        return None;
    }
    let n = crate::jsx::number;
    let pct = |v: f64| format!("{}%", n(crate::jsx::round(v)));
    if let Some(growth) = r.swap_growth_mb.filter(|g| *g > t.swap_growth_mb) {
        let now = match (r.swap_used_mb, r.swap_total_mb) {
            (Some(used), Some(total)) if total > 0.0 => format!(", ora {} GB su {}", gb(used / 1024.0), gb(total / 1024.0)),
            _ => String::new(),
        };
        return Some(PressureVerdict {
            cause: "swap",
            reason: format!(
                "Memoria sotto pressione (swap): lo swap è cresciuto di {} GB negli ultimi {} minuti{now}, sopra la soglia di {} GB. {TAIL}", // allow-italian
                gb(growth / 1024.0),
                n(t.swap_growth_min),
                gb(t.swap_growth_mb / 1024.0),
            ),
        });
    }
    if let (Some(avail), Some(pages), Some(size), Some(ram)) = (r.avail_mb, r.compressor_pages, r.page_size, r.total_ram_bytes) {
        if avail < t.free_mb && ram > 0.0 {
            let bytes = pages * size;
            let share = bytes / ram * 100.0;
            if share > t.compressor_pct {
                return Some(PressureVerdict {
                    cause: "compressor",
                    reason: format!(
                        "Memoria sotto pressione (compressione): {} GB compressi su {} di RAM, il {}, sopra la soglia del {}, e solo {} MB disponibili, sotto i {}. {TAIL}", // allow-italian
                        gb(bytes / 1024f64.powi(3)),
                        gb(ram / 1024f64.powi(3)),
                        pct(share),
                        pct(t.compressor_pct),
                        n(crate::jsx::round(avail)),
                        n(t.free_mb),
                    ),
                });
            }
        }
    }
    if let Some(level) = r.pressure_level.filter(|l| *l >= t.pressure_level) {
        let name = if level >= 4.0 { "critical" } else { "warn" };
        return Some(PressureVerdict {
            cause: "pressure",
            reason: format!(
                "Memoria sotto pressione (kernel): il livello di pressione di macOS è {} ({name}), alla soglia {} o sopra. {TAIL}", // allow-italian
                n(level),
                n(t.pressure_level),
            ),
        });
    }
    None
}

static STAGED: Mutex<Option<PressureReading>> = Mutex::new(None);

/// The reading a test server stages in place of the real one.
pub fn stage_pressure_reading(reading: Option<PressureReading>) {
    *STAGED.lock().unwrap_or_else(|e| e.into_inner()) = reading;
}

pub fn staged_pressure_reading() -> Option<PressureReading> {
    STAGED.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// `sysctl -n kern.memorystatus_vm_pressure_level` as a number.
pub fn parse_pressure_level(out: &str) -> Option<f64> {
    let trimmed = crate::jsx::trim(out);
    (!trimmed.is_empty() && trimmed.bytes().all(|b| b.is_ascii_digit())).then(|| trimmed.parse().ok()).flatten()
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct SwapPoint {
    pub at: f64,
    #[serde(rename = "usedMB")]
    pub used_mb: f64,
}

/// How much swap grew inside the window that ends at the last point.
pub fn swap_growth_mb(points: &[SwapPoint], window_ms: f64) -> Option<f64> {
    let last = points.last()?;
    let inside: Vec<f64> = points.iter().filter(|p| p.at >= last.at - window_ms && p.at <= last.at).map(|p| p.used_mb).collect();
    (inside.len() >= 2).then(|| last.used_mb - inside.into_iter().fold(f64::INFINITY, f64::min))
}

/// The swap points of the longest window a threshold can ask for.
#[derive(Default)]
pub struct SwapHistory {
    list: Vec<SwapPoint>,
}

impl SwapHistory {
    pub fn observe(&mut self, samples: &[MemSample]) {
        let last_at = self.list.last().map_or(f64::NEG_INFINITY, |p| p.at);
        for s in samples {
            if let Some(used) = s.swap_used_mb.filter(|v| v.is_finite() && s.at > last_at) {
                self.list.push(SwapPoint { at: s.at, used_mb: used });
            }
        }
        if let Some(newest) = self.list.last().map(|p| p.at) {
            let keep = MEM_GATE_SWAP_GROWTH_MIN_RANGE.1 as f64 * 60_000.0;
            let old = self.list.iter().take_while(|p| p.at < newest - keep).count();
            self.list.drain(..old);
        }
    }

    pub fn points(&self) -> &[SwapPoint] {
        &self.list
    }
}

/// The verdict from the sampler's readings. `sample_gap_ms` is `MEM_SAMPLE_GAP_MS`
/// of `services/mem-signal.ts`.
#[allow(clippy::too_many_arguments)]
pub fn pressure_from_samples(
    samples: &[MemSample],
    now: f64,
    platform: &str,
    total_ram_bytes: Option<f64>,
    thresholds: &PressureThresholds,
    history: Option<&mut SwapHistory>,
    sample_gap_ms: f64,
) -> Option<PressureVerdict> {
    let last = samples.last()?;
    if last.at > now || now - last.at > sample_gap_ms {
        return None;
    }
    let window = thresholds.swap_growth_min * 60_000.0;
    let growth = match history {
        Some(history) => {
            history.observe(samples);
            swap_growth_mb(history.points(), window)
        }
        None => {
            let points: Vec<SwapPoint> =
                samples.iter().filter_map(|s| s.swap_used_mb.map(|used| SwapPoint { at: s.at, used_mb: used })).collect();
            swap_growth_mb(&points, window)
        }
    };
    let reading = PressureReading {
        platform: platform.to_string(),
        swap_used_mb: last.swap_used_mb,
        swap_total_mb: last.swap_total_mb,
        swap_growth_mb: growth,
        compressor_pages: last.compressor_pages,
        page_size: last.page_size,
        total_ram_bytes,
        pressure_level: last.pressure_level,
        avail_mb: last.avail_gb.map(|g| g * 1000f64.powi(3) / 1024f64.powi(2)),
    };
    pressure_verdict(&reading, thresholds)
}
