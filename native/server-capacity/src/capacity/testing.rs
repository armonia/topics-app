//! Stand-ins for the slices of other cards, for the tests and the parity driver
//! only. The formulas follow the TypeScript they replace, and the parity test
//! runs them against it.

use std::sync::Mutex;

use super::num;
use crate::js_compat::{fixed, SPACE};
use crate::ports::*;

pub struct Rules;

fn clamped_median(values: &[f64], floor: f64, ceiling: f64) -> f64 {
    let clean = num::sorted(values.iter().copied().filter(|n| n.is_finite() && *n >= 0.0));
    if clean.is_empty() {
        return floor;
    }
    let mid = clean.len() / 2;
    let median = if clean.len() % 2 == 1 { clean[mid] } else { (clean[mid - 1] + clean[mid]) / 2.0 };
    num::clamp(median, floor, ceiling)
}

fn captured(pattern: &str, text: &str) -> Option<f64> {
    num::finite(Some(num::parse(fixed(pattern).captures(text)?.get(1)?.as_str())))
}

impl CapacityRules for Rules {
    fn machine_budget(&self, sample: &BudgetSample, share: f64) -> MachineBudget {
        let cores = if sample.cores > 0.0 { sample.cores } else { 1.0 };
        let cpu_core_units = num::max(0.5, cores * share);
        let free_of_others = sample.other_core_units.map_or(cores, |other| num::max(0.0, cores - num::max(0.0, other)));
        MachineBudget {
            cpu_core_units,
            usable_core_units: num::min(cpu_core_units, free_of_others * share),
            free_quota_mem_gb: sample.available_mem_gb.map(|avail| num::max(0.0, avail) * share),
        }
    }
    fn agent_core_cost(&self, recent: &[f64]) -> f64 {
        clamped_median(recent, 0.5, 4.0)
    }
    fn agent_mem_cost(&self, recent: &[f64]) -> f64 {
        clamped_median(recent, AGENT_COST_FLOOR_MEM_GB, AGENT_COST_CEILING_MEM_GB)
    }
    fn clamp_global_cap(&self, max: f64) -> f64 {
        if !max.is_finite() {
            1.0
        } else if max.trunc() == 0.0 {
            0.0
        } else {
            num::clamp(max.trunc(), 1.0, 20.0)
        }
    }
    fn checks_mem_floor_gb(&self, written: Option<f64>) -> f64 {
        num::finite(written).map_or(CHECKS_MEM_FLOOR_DEFAULT_GB, |gb| num::round(num::clamp(gb, 0.0, 16.0)))
    }
    fn is_ci_evidence(&self, cmd: &str) -> bool {
        num::trim(cmd).starts_with("github-ci:")
    }
    fn runs_remotely(&self, template: &str, cmd: &str) -> bool {
        !num::trim(template).is_empty() && fixed(r"(?-u:\b)(e2e|playwright|test:unit|test:touched|bun test|build|vite build)(?-u:\b)").is_match(cmd)
    }
    fn format_memory_owners(&self, families: &[MemoryFamily]) -> Option<String> {
        let parts: Vec<String> = families.iter().map(|f| format!("{} {} GB", f.name, num::fixed(f.gb, 1))).collect();
        (!parts.is_empty()).then(|| format!("Fuori da Topics la memoria la tengono: {}.", parts.join(", "))) // allow-italian: the sentence shown on the card
    }
    fn swap_used_mb(&self, out: &str) -> Option<f64> {
        captured("used = ([0-9.]+)M", out)
    }
    fn swap_total_mb(&self, out: &str) -> Option<f64> {
        captured("total = ([0-9.]+)M", out)
    }
    fn pressure_level(&self, out: &str) -> Option<f64> {
        captured(&format!("^[{SPACE}]*([0-9]+)[{SPACE}]*$"), out)
    }
}

/// A machine whose every reading is written down.
#[derive(Default)]
pub struct Machine {
    pub now: Mutex<f64>,
    pub platform: &'static str,
    pub cores: f64,
    pub total_mem_bytes: f64,
    pub load1: f64,
    pub linux_mb: Option<f64>,
    pub vm_stat: Option<String>,
    pub swap: Option<String>,
    pub level: Option<String>,
    /// The binary of every command run.
    pub asked: Mutex<Vec<String>>,
    /// `Err` is a probe that throws.
    pub fleet: Mutex<Option<Result<FleetReading, PortError>>>,
    pub session_cores: Vec<f64>,
    pub card_peaks: Vec<f64>,
    /// `Err` is a sampler that throws; `None` gives back the fallback.
    pub cpu: Option<Result<f64, PortError>>,
    pub weights: Vec<CardMemWeight>,
    pub runs: Vec<CheckRun>,
    pub held_checks: Vec<Option<String>>,
}

impl CapacityMachine for Machine {
    fn now_ms(&self) -> f64 {
        *super::lock(&self.now)
    }
    fn platform(&self) -> &str {
        self.platform
    }
    fn cores(&self) -> f64 {
        self.cores
    }
    fn total_mem_bytes(&self) -> f64 {
        self.total_mem_bytes
    }
    fn load1(&self) -> f64 {
        self.load1
    }
    fn disk_blocks(&self, path: &str) -> Option<(f64, f64)> {
        (path != "/missing").then_some((4096.0, 25_000_000.0))
    }
    fn linux_available_mb(&self) -> Option<f64> {
        self.linux_mb
    }
    fn record_spawn(&self, _kind: &str, _site: &str) {}
    fn read_command(&self, argv: &[&str]) -> Option<String> {
        super::lock(&self.asked).push(argv.first()?.to_string());
        match argv.last().copied() {
            Some("vm.swapusage") => self.swap.clone(),
            Some("kern.memorystatus_vm_pressure_level") => self.level.clone(),
            _ => self.vm_stat.clone(),
        }
    }
    fn read_vm_stat(&self) -> Option<String> {
        super::lock(&self.asked).push(super::memory::VM_STAT_BIN.into());
        self.vm_stat.clone()
    }
    fn fleet(&self) -> Result<Option<FleetReading>, PortError> {
        super::lock(&self.fleet).clone().transpose()
    }
    fn session_core_units(&self) -> Result<Vec<f64>, PortError> {
        Ok(self.session_cores.clone())
    }
    fn recent_card_peaks_gb(&self) -> Result<Vec<f64>, PortError> {
        Ok(self.card_peaks.clone())
    }
    fn card_peak_gb(&self, task_id: &str) -> Option<f64> {
        task_id.strip_prefix("peak-")?.parse().ok()
    }
    fn cpu_pct(&self, fallback: Option<f64>) -> Result<Option<f64>, PortError> {
        self.cpu.clone().map_or(Ok(fallback), |cpu| cpu.map(Some))
    }
    fn card_weights(&self) -> Vec<CardMemWeight> {
        self.weights.clone()
    }
    fn check_runs(&self) -> Vec<CheckRun> {
        self.runs.clone()
    }
    fn checks_held_for_memory(&self) -> Vec<Option<String>> {
        self.held_checks.clone()
    }
}
