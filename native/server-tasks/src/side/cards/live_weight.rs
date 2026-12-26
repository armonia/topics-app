//! `server/lib/card-live-weight.ts` and `services/card-live-sampler.ts`: memory,
//! CPU and disk per card, in memory only.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use super::text::round;

const FINISHED_KEPT_MS: i64 = 10 * 60_000;
pub const LIVE_READING_MAX_AGE_MS: i64 = 2 * 60_000;
const COST_KEPT: usize = 30;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CardLoadSample {
    pub task_id: String,
    #[serde(rename = "memMB")]
    pub mem_mb: f64,
    pub cpu_pct: Option<f64>,
    pub pids: Vec<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardLiveWeight {
    pub task_id: String,
    #[serde(rename = "memMB")]
    pub mem_mb: f64,
    #[serde(rename = "peakMB")]
    pub peak_mb: f64,
    pub cpu_pct: Option<f64>,
    pub peak_cpu_pct: Option<f64>,
    pub disk_bytes_per_sec: Option<f64>,
    pub peak_disk_bytes_per_sec: Option<f64>,
    pub samples: i64,
    pub at: i64,
    #[serde(rename = "checkMB", skip_serializing_if = "Option::is_none")]
    pub check_mb: Option<f64>,
    #[serde(rename = "checkPeakMB", skip_serializing_if = "Option::is_none")]
    pub check_peak_mb: Option<f64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SamplingCost {
    pub samples: usize,
    pub cpu_ms_per_sample: Option<f64>,
    pub core_share_pct: Option<f64>,
    pub machine_pct: Option<f64>,
}

#[derive(Debug, Serialize)]
pub struct CheckTree {
    #[serde(rename = "taskId")]
    pub task_id: String,
    #[serde(rename = "memMB")]
    pub mem_mb: f64,
    #[serde(rename = "peakMB")]
    pub peak_mb: f64,
}

/// A map that lists in insertion order, as a JavaScript `Map`.
struct Ordered<V>(Vec<(String, V)>);

impl<V> Ordered<V> {
    fn get(&self, key: &str) -> Option<&V> {
        self.0.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }
    fn set(&mut self, key: &str, value: V) {
        match self.0.iter_mut().find(|(k, _)| k == key) {
            Some(entry) => entry.1 = value,
            None => self.0.push((key.into(), value)),
        }
    }
    fn remove(&mut self, key: &str) -> Option<V> {
        let at = self.0.iter().position(|(k, _)| k == key)?;
        Some(self.0.remove(at).1)
    }
}

/// Cumulative bytes a process read and wrote; `None` where it cannot be read.
pub fn proc_disk_bytes(pid: i64) -> Option<f64> {
    if !cfg!(target_os = "linux") {
        // Bun reads it through `libSystem` on macOS: not ported, reads unknown.
        return None;
    }
    let text = std::fs::read_to_string(format!("/proc/{pid}/io")).ok()?;
    let field = |name: &str| text.lines().find_map(|l| l.strip_prefix(name)?.trim().parse::<f64>().ok());
    Some(field("read_bytes:")? + field("write_bytes:")?)
}

pub struct CardLiveWeights {
    live: Ordered<CardLiveWeight>,
    finished: Ordered<CardLiveWeight>,
    checks: Ordered<(f64, f64)>,
    last_read_at: i64,
    prev_disk: HashMap<i64, (f64, i64)>,
    costs: Vec<(f64, i64)>,
}

impl Default for CardLiveWeights {
    fn default() -> Self {
        Self { live: Ordered(Vec::new()), finished: Ordered(Vec::new()), checks: Ordered(Vec::new()), last_read_at: i64::MIN, prev_disk: HashMap::new(), costs: Vec::new() }
    }
}

fn max(a: Option<f64>, b: Option<f64>) -> Option<f64> {
    match (a, b) {
        (None, b) => b,
        (a, None) => a,
        (Some(a), Some(b)) => Some(a.max(b)),
    }
}

impl CardLiveWeights {
    pub fn record(&mut self, samples: &[CardLoadSample], read_at: Option<i64>, now: i64, disk_bytes: &dyn Fn(i64) -> Option<f64>) {
        if let Some(read) = read_at {
            if read <= self.last_read_at {
                return;
            }
            self.last_read_at = read;
        }
        let at = read_at.unwrap_or(now);
        let mut next_disk = HashMap::new();
        let mut seen = Vec::new();
        for s in samples {
            if s.task_id.is_empty() || !s.mem_mb.is_finite() || s.mem_mb < 0.0 {
                continue;
            }
            seen.push(s.task_id.as_str());
            let mut disk = None;
            for &pid in &s.pids {
                let Some(bytes) = disk_bytes(pid) else { continue };
                next_disk.insert(pid, (bytes, at));
                let Some(&(before, then)) = self.prev_disk.get(&pid) else { continue };
                if at <= then || bytes < before {
                    continue;
                }
                disk = Some(disk.unwrap_or(0.0) + (bytes - before) * 1000.0 / (at - then) as f64);
            }
            let finished = self.finished.remove(&s.task_id);
            let old = self.live.get(&s.task_id).or(finished.as_ref());
            let next = CardLiveWeight {
                task_id: s.task_id.clone(),
                mem_mb: s.mem_mb,
                peak_mb: old.map_or(0.0, |o| o.peak_mb).max(s.mem_mb),
                cpu_pct: s.cpu_pct,
                peak_cpu_pct: max(old.and_then(|o| o.peak_cpu_pct), s.cpu_pct),
                disk_bytes_per_sec: disk.map(round),
                peak_disk_bytes_per_sec: max(old.and_then(|o| o.peak_disk_bytes_per_sec), disk.map(round)),
                samples: old.map_or(0, |o| o.samples) + 1,
                at,
                check_mb: None,
                check_peak_mb: None,
            };
            self.live.set(&s.task_id, next);
        }
        self.prev_disk = next_disk;
        let gone: Vec<String> = self.live.0.iter().filter(|(k, _)| !seen.contains(&k.as_str())).map(|(k, _)| k.clone()).collect();
        for task in gone {
            if let Some(w) = self.live.remove(&task) {
                self.finished.set(&task, w);
            }
        }
        self.finished.0.retain(|(_, w)| at - w.at <= FINISHED_KEPT_MS);
    }

    fn with_checks(&self, w: &CardLiveWeight) -> CardLiveWeight {
        let mut w = w.clone();
        if let Some(&(mb, peak)) = self.checks.get(&w.task_id) {
            w.check_mb = Some(round(mb));
            w.check_peak_mb = Some(round(peak));
        }
        w
    }

    pub fn get(&self, task_id: &str, now: i64) -> Option<CardLiveWeight> {
        let w = self.live.get(task_id)?;
        (now - w.at <= LIVE_READING_MAX_AGE_MS).then(|| self.with_checks(w))
    }

    pub fn last_peak_mb(&self, task_id: &str, min_readings: i64) -> Option<f64> {
        let w = self.live.get(task_id).or_else(|| self.finished.get(task_id))?;
        (w.samples >= min_readings).then_some(w.peak_mb)
    }

    pub fn list(&self) -> Vec<CardLiveWeight> {
        self.live.0.iter().map(|(_, w)| self.with_checks(w)).collect()
    }

    pub fn note_check_tree(&mut self, task_id: &str, mb: Option<f64>) {
        if task_id.is_empty() {
            return;
        }
        match mb.filter(|mb| mb.is_finite() && *mb > 0.0) {
            None => {
                self.checks.remove(task_id);
            }
            Some(mb) => {
                let peak = self.checks.get(task_id).map_or(0.0, |c| c.1).max(mb);
                self.checks.set(task_id, (mb, peak));
            }
        }
    }

    pub fn check_tree_mb(&self, task_id: &str) -> Option<f64> {
        self.checks.get(task_id).map(|c| c.0)
    }

    pub fn check_peak_mb(&self, task_id: &str) -> Option<f64> {
        self.checks.get(task_id).map(|c| c.1)
    }

    pub fn check_trees(&self) -> Vec<CheckTree> {
        self.checks.0.iter().map(|(t, (mb, peak))| CheckTree { task_id: t.clone(), mem_mb: round(*mb), peak_mb: round(*peak) }).collect()
    }

    pub fn note_cost(&mut self, cpu_ms: f64, now: i64) {
        if !cpu_ms.is_finite() || cpu_ms < 0.0 {
            return;
        }
        self.costs.push((cpu_ms, now));
        if self.costs.len() > COST_KEPT {
            self.costs.remove(0);
        }
    }

    pub fn cost(&self, cores: f64) -> SamplingCost {
        if self.costs.is_empty() {
            return SamplingCost { samples: 0, cpu_ms_per_sample: None, core_share_pct: None, machine_pct: None };
        }
        let n = self.costs.len();
        let mean = self.costs.iter().map(|c| c.0).sum::<f64>() / n as f64;
        let span = (n > 1).then(|| (self.costs[n - 1].1 - self.costs[0].1) as f64 / (n - 1) as f64);
        let core = span.filter(|s| *s > 0.0).map(|s| mean / s * 100.0);
        SamplingCost {
            samples: n,
            cpu_ms_per_sample: Some(round(mean * 100.0) / 100.0),
            core_share_pct: core.map(|c| round(c * 1000.0) / 1000.0),
            machine_pct: core.map(|c| round(c / cores.max(1.0) * 1000.0) / 1000.0),
        }
    }

    /// `sampleCardLiveWeights` once the consumption table has been read: the
    /// caller measures the CPU time around that read.
    pub fn note_sample(&mut self, loads: &[CardLoadSample], table_at: Option<i64>, cpu_ms: f64, now: i64) {
        if let Some(at) = table_at {
            self.record(loads, Some(at), now, &proc_disk_bytes);
        }
        self.note_cost(cpu_ms, now);
    }
}
