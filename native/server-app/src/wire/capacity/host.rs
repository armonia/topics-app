//! The machine as the other areas measure it (`CapacityMachine`,
//! `HeavySlotMachine`). Services of other areas are looked up at each reading.

use std::sync::{Arc, Mutex, PoisonError};

use topics_server_capacity::api::{machine_simulator_watch, pressure_off, shared_available_mem_gb, HeavyPressure};
use topics_server_capacity::ports::{CapacityMachine, CardMemWeight, CheckRun, FleetReading, HeavySlotMachine, PortError, ProjectLoad};
use topics_server_core::{js, Recent};
use topics_server_fleet::machine::{cpu, host};
use topics_server_fleet::machine::host::load_average;
use topics_server_metering::machine::fleet::{Fleet, FleetLoadReading};
use topics_server_metering::machine::governor::freezable_runs;
use topics_server_review::checks::brakes::Brakes;
use topics_server_tasks::side::cards::live_weight::CardLiveWeights;

use super::{not_wired_once, Peaks};
use crate::App;

const FLEET: &str = "server-metering::machine::fleet::Fleet";

#[derive(Clone)]
pub(crate) struct Host {
    pub app: Arc<App>,
}

impl Host {
    pub fn new(app: Arc<App>) -> Self {
        Self { app }
    }

    /// The synchronous probe, one for every caller of the same moment.
    pub fn available_mem_gb(&self) -> Option<f64> {
        static LAST: Recent<f64> = Recent::new();
        shared_available_mem_gb(&LAST, self)
    }

    fn measured_fleet(&self) -> Result<Arc<Fleet>, PortError> {
        self.app.services.find::<Fleet>().ok_or_else(|| {
            not_wired_once(FLEET);
            format!("not wired: {FLEET}")
        })
    }
}

fn fleet_reading(load: FleetLoadReading) -> FleetReading {
    FleetReading {
        core_units: load.core_units,
        scripts_core_units: load.scripts_core_units,
        other_core_units: Some(load.other_core_units),
        other_by_project: load
            .other_by_project
            .into_iter()
            .map(|p| ProjectLoad {
                project_path: p.project_path.as_str().unwrap_or_default().to_string(),
                process_count: p.process_count.as_f64().unwrap_or(0.0),
                memory_mb: p.memory_mb.as_f64().unwrap_or(0.0),
                core_units: p.core_units,
            })
            .collect(),
        mem_gb: load.mem_gb,
        at: Some(load.at),
    }
}

impl CapacityMachine for Host {
    fn now_ms(&self) -> f64 {
        js::now_ms() as f64
    }

    fn platform(&self) -> &str {
        host::platform()
    }

    fn cores(&self) -> f64 {
        cpu::machine_cores() as f64
    }

    fn total_mem_bytes(&self) -> f64 {
        host::memory_bytes().map_or(0.0, |(total, _)| total)
    }

    fn load1(&self) -> f64 {
        topics_server_system_around::housekeeping::database::load1()
    }

    fn disk_blocks(&self, path: &str) -> Option<(f64, f64)> {
        // The product is all the caller reads: free bytes as blocks of one byte.
        topics_server_fleet::primary::switch::free_bytes_of(path.as_ref()).map(|free| (1.0, free as f64))
    }

    fn linux_available_mb(&self) -> Option<f64> {
        use topics_server_prompt::memory_gate::{read_linux_available_mb, read_text_sync};
        read_linux_available_mb(&read_text_sync)
    }

    fn record_spawn(&self, kind: &str, site: &str) {
        topics_server_fleet::processes::misc::record_server_spawn(kind, site, None);
    }

    fn fleet(&self) -> Result<Option<FleetReading>, PortError> {
        Ok(self.measured_fleet()?.load().map(fleet_reading))
    }

    fn session_core_units(&self) -> Result<Vec<f64>, PortError> {
        Ok(self.measured_fleet()?.session_core_units())
    }

    fn recent_card_peaks_gb(&self) -> Result<Vec<f64>, PortError> {
        Ok(self.app.services.get::<Peaks>().recent_gb())
    }

    fn card_peak_gb(&self, task_id: &str) -> Option<f64> {
        self.app.services.get::<Peaks>().peak_gb(task_id)
    }

    fn cpu_pct(&self, fallback: Option<f64>) -> Result<Option<f64>, PortError> {
        Ok(cpu::machine_cpu_pct(fallback))
    }

    fn card_weights(&self) -> Vec<CardMemWeight> {
        // The port cannot fail. Without the ledger nobody records a check tree
        // in this process, so the empty list is what Bun's ledger holds then.
        let Some(weights) = self.app.services.find::<Mutex<CardLiveWeights>>() else {
            not_wired_once("server-tasks::side::cards::live_weight::CardLiveWeights");
            return Vec::new();
        };
        let trees = weights.lock().unwrap_or_else(PoisonError::into_inner).check_trees();
        trees.into_iter().map(|t| CardMemWeight { task_id: t.task_id, mem_mb: t.mem_mb, peak_mb: t.peak_mb }).collect()
    }

    fn check_runs(&self) -> Vec<CheckRun> {
        freezable_runs().into_iter().map(|r| CheckRun { task_id: r.task_id, queued: r.queued }).collect()
    }

    fn checks_held_for_memory(&self) -> Vec<Option<String>> {
        // Same as `card_weights`: with no brakes, no check is held by them.
        self.app.services.find::<Brakes>().map_or_else(
            || {
                not_wired_once("server-review::checks::brakes::Brakes");
                Vec::new()
            },
            |brakes| brakes.memory_waiting(),
        )
    }
}

impl HeavySlotMachine for Host {
    fn now_ms(&self) -> i64 {
        js::now_ms()
    }

    /// `createDefaultHeavySlotBroker`: its own probe, not the plugged sample,
    /// and what the system calls free when the probe says nothing.
    fn pressure(&self) -> HeavyPressure {
        if pressure_off() {
            return HeavyPressure::UNMEASURED;
        }
        // Zero on Windows means "not measured", and reads as no block.
        let load = load_average().filter(|load| *load > 0.0).map(|load| load / cpu::machine_cores().max(1) as f64);
        // `memory_bytes` has no free figure on macOS (0): that is unmeasured.
        let free = || host::memory_bytes().map(|(_, free)| free / 1e9).filter(|free| *free > 0.0);
        HeavyPressure { available_mem_gb: self.available_mem_gb().or_else(free), cpu_pct: cpu::machine_cpu_pct(None), load_per_core: load }
    }

    fn alive(&self, pid: i64) -> bool {
        use topics_server_machine::heavy_slot::Machine;
        topics_server_machine::pressure::System::default().alive(pid)
    }

    fn is_simulator_boot(&self, label: &str) -> bool {
        machine_simulator_watch().is_some_and(|watch| watch.is_boot(label))
    }

    fn simulator_start(&self, id: &str, label: &str, placeless: bool) {
        if let Some(watch) = machine_simulator_watch() {
            watch.start(id, label, placeless);
            watch.run();
        }
    }

    fn simulator_ended(&self, id: &str) {
        if let Some(watch) = machine_simulator_watch() {
            watch.ended(id);
        }
    }

    fn simulator_booting(&self, id: &str) -> bool {
        machine_simulator_watch().is_some_and(|watch| watch.booting(id))
    }
}
