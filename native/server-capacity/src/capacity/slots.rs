//! How many agents may run together on this machine.
//!
//! Agents mostly wait on the network, so the structural number comes from cores
//! and memory. The live brake is a credit on the CPU our own fleet burns, never
//! the load average: that belongs to the whole machine, and a brake measuring
//! itself settles at one agent.

use std::sync::{Arc, Mutex};

use serde::Serialize;

use super::check_queue::{check_queue_snapshot, CheckQueueSnapshot};
use super::{lock, memory, num};
use crate::ports::{
    BudgetSample, CapacityMachine, CapacityRules, CardMemWeight, FleetReading, PortError, ProjectLoad, BUDGET_SHARE_DEFAULT, BUDGET_SHARE_MAX,
    BUDGET_SHARE_MIN,
};

const MAX_AUTO_CAP: f64 = 8.0;
/// Memory a seat is priced at, by runtime.
pub const GB_PER_AGENT_CLI: f64 = 3.0;
pub const GB_PER_AGENT_NATIVE: f64 = 1.5;
/// Measured peak of one agent that is a process.
pub const CLI_AGENT_PEAK_GB: f64 = 0.42;
pub const NATIVE_NO_LOCAL_CHECK_RESERVATION_GB: f64 = 1.0;
/// Price and floor of a sub-agent living inside the server.
pub const NATIVE_CHILD_PRICE_GB: f64 = 0.5;
pub const NATIVE_CHILD_FLOOR_GB: f64 = 1.5;

/// Our share of what the others leave free.
const FLEET_CPU_SHARE: f64 = 0.5;
const CORES_PER_NEW_SLOT: f64 = 1.0;
/// One agent alone, even compiling, does not shut the door on the second.
const FLEET_MIN_SLOTS: f64 = 2.0;

/// How long a reading of the others' CPU counts.
pub const OTHER_WINDOW_MS: f64 = 45_000.0;

struct Structural {
    by_cores: f64,
    by_mem: f64,
}

fn structural(cores: f64, total_mem_gb: f64, agents_are_processes: bool) -> Structural {
    let price = if agents_are_processes { GB_PER_AGENT_CLI } else { GB_PER_AGENT_NATIVE };
    Structural { by_cores: num::clamp(num::round(cores / 3.0), 2.0, 6.0), by_mem: num::max(1.0, (total_mem_gb / price).floor()) }
}

/// What this machine sustains in regime, whatever it is doing now. It sizes the
/// share of cores each agent gets, so it must not move with the load.
pub fn structural_dispatch_capacity(machine: &dyn CapacityMachine, agents_are_processes: bool) -> f64 {
    let base = structural(machine.cores(), machine.total_mem_bytes() / 1e9, agents_are_processes);
    num::clamp(num::min(base.by_cores, base.by_mem), 1.0, MAX_AUTO_CAP)
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetSlots {
    pub slots: f64,
    pub budget_cores: f64,
    pub free_cores: f64,
}

/// A credit, not a division: an agent that costs one core adds one to `running`
/// and takes one from what is left, so the cap stays still.
pub fn fleet_slot_budget(cores: f64, our_core_units: f64, running: f64, other_core_units: Option<f64>) -> FleetSlots {
    let free_of_others = other_core_units.map_or(cores, |other| num::max(0.0, cores - num::max(0.0, other)));
    let budget_cores = num::max(1.0, free_of_others * FLEET_CPU_SHARE);
    let free_cores = num::clamp(budget_cores - num::max(0.0, our_core_units), 0.0, budget_cores);
    let fresh = (free_cores / CORES_PER_NEW_SLOT).floor();
    FleetSlots { slots: num::max(FLEET_MIN_SLOTS, num::max(0.0, running) + fresh), budget_cores, free_cores }
}

/// The CPU of everybody else, smoothed over a window of time.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct OtherLoad {
    /// When and how much, oldest first.
    pub samples: Vec<(f64, f64)>,
    pub held: Option<f64>,
    last_at: Option<f64>,
}

impl OtherLoad {
    /// The median of the window. It rises at once and comes down only when the
    /// whole window is under the held value, so a burst cannot make the cap swing.
    /// `at` identifies the reading: the same one twice is one sample.
    pub fn smooth(&mut self, other: Option<f64>, now: f64, at: Option<f64>) -> Option<f64> {
        let other = num::finite(other)?;
        if at.is_some() && self.last_at == at && self.held.is_some() {
            return self.held;
        }
        if at.is_some() {
            self.last_at = at;
        }
        self.samples.push((now, num::max(0.0, other)));
        let expired = self.samples.iter().take_while(|(then, _)| now - then > OTHER_WINDOW_MS).count();
        self.samples.drain(..expired);
        let sorted = num::sorted(self.samples.iter().map(|(_, units)| *units));
        let median = sorted.get(sorted.len().div_ceil(2).saturating_sub(1)).copied().unwrap_or(0.0);
        let peak = sorted.last().copied().unwrap_or(0.0);
        if self.held.is_none_or(|held| median >= held || peak < held) {
            self.held = Some(median);
        }
        self.held
    }
}

/// The historical count, for a machine whose fleet cannot be measured.
fn load_average_slots(cores: f64, load1: f64) -> f64 {
    num::max(1.0, (num::clamp(cores - load1, 0.0, cores) / 2.0).ceil())
}

/// The knob of the cap "by resources", and who is frozen now.
#[derive(Clone, Debug, PartialEq)]
pub struct BudgetKnob {
    pub share: f64,
    /// Frozen by the governor, and by the swap freezer.
    pub frozen: f64,
    pub swap_frozen: f64,
    /// Is the cap "by resources" in force?
    pub resources: bool,
}

impl Default for BudgetKnob {
    fn default() -> Self {
        Self { share: BUDGET_SHARE_DEFAULT, frozen: 0.0, swap_frozen: 0.0, resources: false }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrozenBy {
    pub governor: f64,
    pub swap_freezer: f64,
}

/// The two whole-machine percentages a person is shown.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineShares {
    pub machine_cpu_pct: Option<f64>,
    pub machine_mem_pct: Option<f64>,
}

/// The answer of `/api/system/dispatch-capacity`, in the order it is written.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapacityReading {
    pub recommended: f64,
    pub cores: f64,
    #[serde(rename = "totalMemGB")]
    pub total_mem_gb: f64,
    pub load1: f64,
    pub ours_cores: Option<f64>,
    pub budget_cores: f64,
    pub budget_share: f64,
    pub budget_core_units: f64,
    pub usable_core_units: f64,
    pub used_core_units: Option<f64>,
    #[serde(rename = "usedMemGB")]
    pub used_mem_gb: Option<f64>,
    pub other_core_units: Option<f64>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub other_by_project: Vec<ProjectLoad>,
    pub frozen: f64,
    pub frozen_by: FrozenBy,
    #[serde(rename = "availableMemGB")]
    pub available_mem_gb: Option<f64>,
    #[serde(rename = "agentCostMemGB")]
    pub agent_cost_mem_gb: f64,
    pub card_weights: Vec<CardMemWeight>,
    pub check_queue: CheckQueueSnapshot,
    #[serde(rename = "freeQuotaMemGB")]
    pub free_quota_mem_gb: Option<f64>,
    #[serde(flatten)]
    pub shares: MachineShares,
    pub reason: String,
    pub running: f64,
}

/// CPU from the kernel counters, with the raw fleet sum as the fallback of the
/// first reading after boot. Memory is the share that is not available.
pub fn machine_percents(
    fleet: Option<&FleetReading>,
    avail_mem_gb: Option<f64>,
    cores: f64,
    total_mem_gb: f64,
    read_cpu: impl FnOnce(Option<f64>) -> Result<Option<f64>, PortError>,
) -> MachineShares {
    // A fleet without the others' CPU sums to null, which counts as zero.
    let fleet_pct = fleet
        .filter(|_| cores > 0.0)
        .map(|f| ((f.core_units + f.scripts_core_units + f.other_core_units.unwrap_or(0.0)) / cores) * 100.0);
    let cpu = read_cpu(fleet_pct).unwrap_or(None);
    let mem = num::finite(avail_mem_gb).filter(|_| total_mem_gb > 0.0).map(|avail| (1.0 - num::max(0.0, avail) / total_mem_gb) * 100.0);
    let pct = |n: Option<f64>| num::finite(n).map(|n| num::round(num::min(100.0, num::max(0.0, n))));
    MachineShares { machine_cpu_pct: pct(cpu), machine_mem_pct: pct(mem) }
}

/// What the governor reads each beat: the CPU, stamped with its reading.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct GovernorReading {
    pub used: f64,
    pub budget: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<f64>,
}

type MemReader = Box<dyn Fn() -> Result<Option<f64>, PortError> + Send + Sync>;

/// One per server: it holds the window of the others' CPU, shared by every
/// reader of the budget, and the plugged memory sample.
pub struct CapacityMeter {
    machine: Arc<dyn CapacityMachine>,
    rules: Arc<dyn CapacityRules>,
    other: Mutex<OtherLoad>,
    mem_reader: Mutex<Option<Arc<MemReader>>>,
}

impl CapacityMeter {
    pub fn new(machine: Arc<dyn CapacityMachine>, rules: Arc<dyn CapacityRules>) -> Self {
        Self { machine, rules, other: Mutex::default(), mem_reader: Mutex::default() }
    }

    /// Plugs in the sample the server already takes. `None` goes back to a
    /// synchronous probe at every reading.
    pub fn set_available_mem_reader(&self, read: Option<MemReader>) {
        *lock(&self.mem_reader) = read.map(Arc::new);
    }

    /// `None` when it is not measured, a failed probe included: it cannot block.
    pub fn available_mem_gb(&self) -> Option<f64> {
        let plugged = lock(&self.mem_reader).clone();
        match plugged {
            Some(read) => read().unwrap_or(None),
            None => memory::available_mem_gb(self.machine.as_ref()),
        }
    }

    /// The two percentages alone, for the surfaces that are not the board.
    pub fn machine_shares(&self) -> MachineShares {
        let machine = &self.machine;
        machine_percents(None, self.available_mem_gb(), machine.cores(), machine.total_mem_bytes() / 1e9, |fallback| machine.cpu_pct(fallback))
    }

    /// The one sample the gate, the governor and the panel decide on. Our share
    /// includes the commands the agents launched.
    pub fn budget_sample(&self, fleet: Option<&FleetReading>, avail_mem_gb: Option<f64>, cores: f64, total_mem_gb: f64, running: f64) -> BudgetSample {
        BudgetSample {
            cores,
            total_mem_gb,
            our_core_units: fleet.map_or(0.0, |f| f.core_units + f.scripts_core_units),
            other_core_units: fleet.and_then(|f| lock(&self.other).smooth(f.other_core_units, self.machine.now_ms(), f.at)),
            our_mem_gb: fleet.map_or(0.0, |f| f.mem_gb),
            available_mem_gb: num::finite(avail_mem_gb),
            running,
        }
    }

    pub fn governor_read(&self, fleet: &FleetReading, share: f64, avail_mem_gb: Option<f64>, cores: f64, total_mem_gb: f64, running: f64) -> GovernorReading {
        let sample = self.budget_sample(Some(fleet), avail_mem_gb, cores, total_mem_gb, running);
        GovernorReading { used: sample.our_core_units, budget: self.rules.machine_budget(&sample, share).usable_core_units, at: fleet.at }
    }

    /// How many agents may run now, and why. A probe that fails is "not
    /// measured": it falls back to the load average, never to a free pass.
    pub fn compute(&self, running: f64, agents_are_processes: bool, knob: &BudgetKnob) -> CapacityReading {
        let (machine, rules) = (self.machine.as_ref(), self.rules.as_ref());
        let cores = machine.cores();
        let total_mem_gb = machine.total_mem_bytes() / 1e9;
        let load1 = machine.load1();
        let fleet = machine.fleet().unwrap_or(None);
        let avail_mem_gb = self.available_mem_gb();

        let Structural { by_cores, by_mem } = structural(cores, total_mem_gb, agents_are_processes);
        let base = num::min(by_cores, by_mem);
        let sample = self.budget_sample(fleet.as_ref(), avail_mem_gb, cores, total_mem_gb, running);
        // The fleet with its live credit: measured together or not at all.
        let measured = fleet.as_ref().map(|f| (f, fleet_slot_budget(cores, f.core_units, running, sample.other_core_units)));
        let live = measured.as_ref().map_or_else(|| load_average_slots(cores, load1), |(_, credit)| credit.slots);

        let share = num::clamp(knob.share, BUDGET_SHARE_MIN, BUDGET_SHARE_MAX);
        let budget = rules.machine_budget(&sample, share);
        let cost_cores = rules.agent_core_cost(&machine.session_core_units().unwrap_or_default());
        let cost_mem_gb = rules.agent_mem_cost(&machine.recent_card_peaks_gb().unwrap_or_default());
        let recommended = if knob.resources {
            let left = num::max(0.0, budget.usable_core_units - num::max(0.0, sample.our_core_units));
            num::max(0.0, running) + (left / num::max(0.01, cost_cores)).floor()
        } else {
            num::min(base, live)
        };

        let mut reason = format!("{} core → base {}", num::text(cores), num::text(by_cores));
        if by_mem < by_cores {
            reason += &format!(", limitato dalla RAM ({}GB → {})", num::fixed(total_mem_gb, 0), num::text(by_mem)); // allow-italian: the line shown in the settings
        }
        reason += &match &measured {
            Some((f, _)) if knob.resources => {
                format!("; gli agent tengono {} core sui {} utilizzabili", num::fixed(f.core_units, 1), num::fixed(budget.usable_core_units, 1)) // allow-italian: the line shown in the settings
            }
            Some((f, credit)) => {
                let cut = if live < base { format!(", ridotto a {}: ", num::text(live)) } else { "; ".to_string() }; // allow-italian: the line shown in the settings
                format!("{cut}gli agent tengono {} core sui {} di quota", num::fixed(f.core_units, 1), num::fixed(credit.budget_cores, 0)) // allow-italian: the line shown in the settings
            }
            None if live < base => format!(", ridotto per carico (load {})", num::fixed(load1, 1)), // allow-italian: the line shown in the settings
            None => String::new(),
        };

        let frozen_by = FrozenBy { governor: num::max(0.0, knob.frozen), swap_freezer: num::max(0.0, knob.swap_frozen) };
        CapacityReading {
            recommended: num::clamp(recommended, 1.0, MAX_AUTO_CAP),
            cores,
            total_mem_gb: num::tenth(total_mem_gb),
            load1: num::round(load1 * 100.0) / 100.0,
            ours_cores: fleet.as_ref().map(|f| num::tenth(f.core_units)),
            budget_cores: match &measured {
                _ if knob.resources => num::tenth(budget.cpu_core_units),
                Some((_, credit)) => num::tenth(credit.budget_cores),
                None => num::round(cores * FLEET_CPU_SHARE * 10.0) / 10.0,
            },
            budget_share: share,
            budget_core_units: num::tenth(budget.cpu_core_units),
            usable_core_units: num::tenth(budget.usable_core_units),
            used_core_units: fleet.as_ref().map(|_| num::tenth(sample.our_core_units)),
            used_mem_gb: fleet.as_ref().map(|_| num::tenth(sample.our_mem_gb)),
            other_core_units: sample.other_core_units.map(num::tenth),
            other_by_project: fleet
                .iter()
                .flat_map(|f| &f.other_by_project)
                .map(|p| ProjectLoad { core_units: num::tenth(p.core_units), ..p.clone() })
                .collect(),
            frozen: frozen_by.governor + frozen_by.swap_freezer,
            frozen_by,
            available_mem_gb: num::finite(avail_mem_gb).map(num::tenth),
            agent_cost_mem_gb: num::tenth(cost_mem_gb),
            card_weights: machine.card_weights(),
            check_queue: check_queue_snapshot(|id| machine.card_peak_gb(id), &machine.check_runs(), &machine.checks_held_for_memory()),
            free_quota_mem_gb: budget.free_quota_mem_gb.map(num::tenth),
            shares: machine_percents(fleet.as_ref(), avail_mem_gb, cores, total_mem_gb, |fallback| machine.cpu_pct(fallback)),
            reason,
            running,
        }
    }
}

#[cfg(test)]
#[path = "slots_tests.rs"]
mod tests;
