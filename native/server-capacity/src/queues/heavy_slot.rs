//! The broker of heavy-command slots (`server/services/heavy-slot.ts`), with the
//! clock, the machine and process liveness injected.

use std::collections::HashMap;

use serde::Serialize;

use crate::js_compat::{fixed1, round};
use crate::ports::HeavySlotMachine;

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HeavyPressure {
    #[serde(rename = "availableMemGB")]
    pub available_mem_gb: Option<f64>,
    pub cpu_pct: Option<f64>,
    /// 1-minute load divided by the cores, `None` when not measured (never blocks).
    pub load_per_core: Option<f64>,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct HeavySlotConfig {
    #[serde(rename = "maxSlots")]
    pub max_slots: f64,
    #[serde(rename = "memFloorGB")]
    pub mem_floor_gb: f64,
    #[serde(rename = "checkCostGB")]
    pub check_cost_gb: f64,
    #[serde(rename = "warmupMs")]
    pub warmup_ms: f64,
    #[serde(rename = "criticalMemGB")]
    pub critical_mem_gb: f64,
    #[serde(rename = "cpuCeilingPct")]
    pub cpu_ceiling_pct: f64,
    #[serde(rename = "leaseTtlMs")]
    pub lease_ttl_ms: f64,
    #[serde(rename = "maxRunMs")]
    pub max_run_ms: f64,
    #[serde(rename = "waiterTtlMs")]
    pub waiter_ttl_ms: f64,
}

impl HeavyPressure {
    /// Nothing read: nothing blocks.
    pub const UNMEASURED: HeavyPressure = HeavyPressure { available_mem_gb: None, cpu_pct: None, load_per_core: None };
}

/// A third of the cores: each heavy command (tsc, bun test, cargo) runs on several of them.
pub fn heavy_slots_for(cores: usize) -> f64 {
    (cores.max(1) / 3).max(2) as f64
}

pub const HEAVY_SLOT_DEFAULTS: HeavySlotConfig = HeavySlotConfig {
    // Replaced by `heavy_slots_for(cores)` where the machine is known.
    max_slots: 4.0,
    mem_floor_gb: 6.0,
    critical_mem_gb: 1.5,
    check_cost_gb: 4.0,
    warmup_ms: 90_000.0,
    cpu_ceiling_pct: 85.0,
    lease_ttl_ms: 90_000.0,
    max_run_ms: 3_600_000.0,
    waiter_ttl_ms: 45_000.0,
};

impl Default for HeavySlotConfig {
    fn default() -> Self {
        HEAVY_SLOT_DEFAULTS
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Admission {
    pub ok: bool,
    pub reason: String,
}

pub fn admits(held: usize, p: HeavyPressure, cfg: &HeavySlotConfig, warming: usize) -> Admission {
    let no = |reason: String| Admission { ok: false, reason };
    let yes = |reason: &str| Admission { ok: true, reason: reason.to_string() };
    let mem = p.available_mem_gb;
    if held as f64 >= cfg.max_slots {
        return no(format!("{held} heavy commands already running"));
    }
    if let Some(mem) = mem.filter(|m| *m < cfg.critical_mem_gb) {
        return no(format!("memory critical ({} GB available)", fixed1(mem)));
    }
    if let Some(cpu) = p.cpu_pct.filter(|c| *c > cfg.cpu_ceiling_pct) {
        return no(format!("cpu busy ({}%)", topics_server_core::js::number(round(cpu))));
    }
    // A queue of processes does not show in the CPU percentage, which stops at 100: the load does.
    if let Some(load) = p.load_per_core.filter(|l| l * 100.0 > cfg.cpu_ceiling_pct) {
        return no(format!("load high ({} per core)", fixed1(load)));
    }
    if held == 0 {
        return yes("idle");
    }
    if let Some(mem) = mem.filter(|m| *m < cfg.mem_floor_gb) {
        return no(format!("memory low ({} GB available)", fixed1(mem)));
    }
    if let Some(mem) = mem.filter(|m| *m - cfg.check_cost_gb * (warming as f64 + 1.0) < cfg.critical_mem_gb) {
        return no(format!("memory for {held} checks already taken ({} GB available)", fixed1(mem)));
    }
    yes("room")
}

#[derive(Debug, Clone, Serialize)]
pub struct Lease {
    pub id: String,
    pub label: String,
    pub pid: Option<i64>,
    pub since: i64,
    pub renewed: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Waiter {
    pub id: String,
    pub label: String,
    pub pid: Option<i64>,
    pub since: i64,
    pub polled: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum HeavySlotAnswer {
    Granted {
        id: String,
        #[serde(rename = "waitedMs")]
        waited_ms: i64,
    },
    Waiting {
        id: String,
        position: usize,
        reason: String,
    },
}

#[derive(Debug, Clone, Serialize)]
pub struct HeavySlotStatus {
    pub held: Vec<Lease>,
    pub waiting: Vec<Waiter>,
    pub config: HeavySlotConfig,
}

pub struct HeavySlotBroker<M> {
    pub machine: M,
    cfg: HeavySlotConfig,
    /// In the order they were granted, as a `Map` iterates.
    held: Vec<Lease>,
    line: Vec<Waiter>,
    granted: HashMap<String, i64>,
    seq: u64,
}

fn base36(mut n: u64) -> String {
    let mut digits = Vec::new();
    loop {
        digits.push(std::char::from_digit((n % 36) as u32, 36).unwrap_or('0'));
        n /= 36;
        if n == 0 {
            break;
        }
    }
    digits.iter().rev().collect()
}

impl<M: HeavySlotMachine> HeavySlotBroker<M> {
    pub fn new(machine: M, cfg: HeavySlotConfig) -> Self {
        Self { machine, cfg, held: Vec::new(), line: Vec::new(), granted: HashMap::new(), seq: 0 }
    }

    fn head(&self) -> Admission {
        let now = self.machine.now_ms();
        let warming = self.held.iter().filter(|l| ((now - l.since) as f64) < self.cfg.warmup_ms).count();
        admits(self.held.len(), self.machine.pressure(), &self.cfg, warming)
    }

    fn reap(&mut self) {
        let now = self.machine.now_ms();
        let (machine, cfg) = (&self.machine, &self.cfg);
        self.held.retain(|l| {
            let dead = l.pid.is_some_and(|pid| !machine.alive(pid));
            let lapsed = l.pid.is_none() && (now - l.renewed) as f64 > cfg.lease_ttl_ms;
            !(dead || lapsed || (now - l.since) as f64 > cfg.max_run_ms)
        });
        self.line.retain(|w| !(w.pid.is_some_and(|pid| !machine.alive(pid)) || (now - w.polled) as f64 > cfg.waiter_ttl_ms));
    }

    fn drain(&mut self) {
        while !self.line.is_empty() && self.head().ok {
            let w = self.line.remove(0);
            let now = self.machine.now_ms();
            self.granted.insert(w.id.clone(), now - w.since);
            let lease = Lease { id: w.id, label: w.label, pid: w.pid, since: now, renewed: now };
            match self.held.iter_mut().find(|l| l.id == lease.id) {
                Some(slot) => *slot = lease,
                None => self.held.push(lease),
            }
        }
    }

    pub fn request(&mut self, label: &str, pid: Option<i64>, id: Option<&str>) -> HeavySlotAnswer {
        self.reap();
        let now = self.machine.now_ms();
        let id = id.filter(|id| !id.is_empty());
        if let Some(id) = id {
            let waited = self.granted.remove(id);
            let lease = self.held.iter_mut().find(|l| l.id == id);
            if waited.is_some() || lease.is_some() {
                if let Some(lease) = lease {
                    lease.renewed = now;
                }
                return HeavySlotAnswer::Granted { id: id.to_string(), waited_ms: waited.unwrap_or(0) };
            }
        }
        let id = match id.and_then(|id| self.line.iter_mut().find(|w| w.id == id)) {
            Some(waiter) => {
                waiter.polled = now;
                waiter.id.clone()
            }
            None => {
                let id = match id {
                    Some(id) => id.to_string(),
                    None => {
                        let seq = self.seq;
                        self.seq += 1;
                        format!("h{}{}", base36(now.max(0) as u64), base36(seq))
                    }
                };
                self.line.push(Waiter { id: id.clone(), label: label.to_string(), pid, since: now, polled: now });
                id
            }
        };
        self.drain();
        if let Some(waited_ms) = self.granted.remove(&id) {
            return HeavySlotAnswer::Granted { id, waited_ms };
        }
        let position = self.line.iter().position(|w| w.id == id).map_or(0, |i| i + 1);
        let reason = if position > 1 { format!("{} ahead in line", position - 1) } else { self.head().reason };
        HeavySlotAnswer::Waiting { id, position, reason }
    }

    pub fn renew(&mut self, id: &str) -> bool {
        let now = self.machine.now_ms();
        self.held.iter_mut().find(|l| l.id == id).map(|l| l.renewed = now).is_some()
    }

    pub fn release(&mut self, id: &str) -> bool {
        self.granted.remove(id);
        let waiting = self.line.iter().position(|w| w.id == id).map(|i| self.line.remove(i)).is_some();
        let before = self.held.len();
        self.held.retain(|l| l.id != id);
        let had = self.held.len() != before;
        self.reap();
        self.drain();
        had || waiting
    }

    pub fn status(&mut self) -> HeavySlotStatus {
        self.reap();
        HeavySlotStatus { held: self.held.clone(), waiting: self.line.clone(), config: self.cfg }
    }
}
