//! `server/lib/card-memory-peaks.ts`: what one card really costs in memory.
//! The list lives in memory and in one JSON file.

use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

use serde_json::{json, Value};

use crate::ports::CardPeakPorts;

pub const CARD_PEAKS_KEPT: usize = 9;
pub const CARD_PEAK_MAX_AGE_MS: f64 = 72.0 * 60.0 * 60_000.0;
pub const CARD_PEAK_FUTURE_SLACK_MS: f64 = 5.0 * 60_000.0;
/// `MB_PER_GB` of `shared/card-live-weight.ts`.
const MB_PER_GB: f64 = 1024.0;

#[derive(Default)]
struct State {
    /// Kept as read, so that an unknown field of the file is written back as Bun does.
    peaks: Vec<Value>,
    store: Option<PathBuf>,
}

pub struct CardPeaks<P: CardPeakPorts> {
    pub ports: P,
    state: Mutex<State>,
}

fn id_of(entry: &Value) -> &str {
    entry["taskId"].as_str().unwrap_or("")
}

fn gb_of(entry: &Value) -> f64 {
    entry["gb"].as_f64().unwrap_or(0.0)
}

impl<P: CardPeakPorts> CardPeaks<P> {
    pub fn new(ports: P) -> Self {
        Self { ports, state: Mutex::default() }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn max_peak_gb(&self) -> f64 {
        self.ports.total_mem_bytes() / 1e9
    }

    /// `loadCardPeaksFile`: called once at boot.
    pub fn load_file(&self, path: PathBuf, now: i64) {
        let mut state = self.state();
        state.store = Some(path.clone());
        let Ok(bytes) = std::fs::read(&path) else { return };
        let Ok(Value::Array(rows)) = serde_json::from_slice(String::from_utf8_lossy(&bytes).as_bytes()) else { return };
        let max = self.max_peak_gb();
        let mut clean: Vec<Value> = rows
            .into_iter()
            .filter(|r| {
                let gb = r["gb"].as_f64().filter(|g| g.is_finite() && *g > 0.0 && *g <= max);
                let at = r["at"].as_f64().filter(|a| *a <= now as f64 + CARD_PEAK_FUTURE_SLACK_MS);
                r["taskId"].is_string() && gb.is_some() && at.is_some()
            })
            .collect();
        let skip = clean.len().saturating_sub(CARD_PEAKS_KEPT);
        state.peaks = clean.split_off(skip);
    }

    fn persist(state: &State) {
        let Some(path) = &state.store else { return };
        let write = || -> std::io::Result<()> {
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let mut tmp = path.clone().into_os_string();
            tmp.push(format!(".{}.tmp", std::process::id()));
            std::fs::write(&tmp, crate::jsx::stringify(&Value::Array(state.peaks.clone())))?;
            std::fs::rename(&tmp, path)
        };
        // Best effort: the gate falls back to the list.
        let _ = write();
    }

    /// Records the peak of one completed check round, replacing that card's older one.
    pub fn record(&self, task_id: &str, gb: f64, at: i64) {
        if task_id.is_empty() || !gb.is_finite() || gb <= 0.0 || gb > self.max_peak_gb() {
            return;
        }
        let mut state = self.state();
        if let Some(i) = state.peaks.iter().position(|p| id_of(p) == task_id) {
            state.peaks.remove(i);
        }
        state.peaks.push(json!({ "taskId": task_id, "gb": gb, "at": at }));
        let extra = state.peaks.len().saturating_sub(CARD_PEAKS_KEPT);
        state.peaks.drain(..extra);
        Self::persist(&state);
    }

    pub fn recent_gb(&self) -> Vec<f64> {
        self.state().peaks.iter().map(gb_of).collect()
    }

    pub fn peak_gb(&self, task_id: &str) -> Option<f64> {
        self.state().peaks.iter().find(|p| id_of(p) == task_id).map(gb_of)
    }

    pub fn record_live_tree(&self, task_id: &str, mb: Option<f64>) {
        self.ports.note_check_tree(task_id, mb);
    }

    /// The round in flight or the last completed one, the highest.
    pub fn observed_peak_gb(&self, task_id: &str) -> Option<f64> {
        let live = self.ports.check_peak_mb(task_id).unwrap_or(0.0) / MB_PER_GB;
        let top = live.max(self.peak_gb(task_id).unwrap_or(0.0));
        (top > 0.0).then_some(top)
    }

    pub fn measured_gb(&self, now: i64) -> Vec<f64> {
        let max = self.max_peak_gb();
        let now = now as f64;
        self.state()
            .peaks
            .iter()
            .filter(|p| {
                let at = p["at"].as_f64().unwrap_or(f64::NAN);
                now - at <= CARD_PEAK_MAX_AGE_MS && at - now <= CARD_PEAK_FUTURE_SLACK_MS && gb_of(p) <= max
            })
            .map(gb_of)
            .collect()
    }

    pub fn live_tree_gb(&self, task_id: &str) -> Option<f64> {
        self.ports.check_tree_mb(task_id).map(|mb| mb / MB_PER_GB)
    }

    /// `treeFootprintKB`: the pid and its descendants, `None` when nothing could be read.
    pub fn tree_footprint_kb(&self, pid: i64) -> Option<f64> {
        let readings: Vec<f64> = self.ports.descendant_pids(pid).into_iter().filter_map(|p| self.ports.proc_footprint_kb(p)).collect();
        (!readings.is_empty()).then(|| readings.iter().sum())
    }
}
