//! The machine as the dispatcher reads it: the floor, capacity, budget and
//! card weights.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};

use serde_json::{json, Map, Value};
use topics_server_capacity::api::{BudgetKnob, CapacityMeter, MemoryFloorHold};
use topics_server_capacity::ports as capacity;
use topics_server_dispatcher::ports::{PortFuture, PortResult};
use topics_server_fleet::machine::{cpu, host};
use topics_server_fleet::nodes::mem_signal::MemSignal;
use topics_server_metering::machine::fleet::Fleet;
use topics_server_shared::api::process_env;
use topics_server_tasks::side::cards::live_weight::CardLiveWeights;
use topics_server_worktrees::api as worktrees;

use super::super::super::capacity::{Peaks, ResourceBlock};
use super::super::DispatcherHost;
use super::not_wired;

const MB_PER_GB: f64 = 1024.0;

/// `resolveAgentRuntime() === "cli"`: the setting, else the variable; unknown is `cli`.
fn cli_runtime(settings: &Map<String, Value>) -> bool {
    let written = settings.get("agentRuntime").and_then(Value::as_str).map(str::to_string);
    let word = written.or_else(|| std::env::var("TOPICS_AGENT_RUNTIME").ok()).unwrap_or_default().trim().to_lowercase();
    !word.is_empty() && !matches!(word.as_str(), "topics" | "jcode")
}

pub(super) fn worktrees_root(settings: &Map<String, Value>) -> PathBuf {
    let env = process_env();
    let read = |key: &str| env.get(key).cloned();
    topics_server_worktrees::api::worktree_root_dir(&read, settings.get("worktreeRoot").and_then(Value::as_str))
}

impl DispatcherHost {
    pub(super) fn prefs(&self) -> Map<String, Value> {
        self.app.ctx.db.read_blocking(topics_server_prefs::settings::read).unwrap_or_else(|e| {
            eprintln!("[dispatcher] app settings: {e}");
            Map::new()
        })
    }

    /// One text column; empty when it cannot be read.
    pub(super) fn column(&self, sql: &str) -> Vec<String> {
        let read = self.app.ctx.db.read_blocking(|c| {
            let mut query = c.prepare(sql)?;
            let rows = query.query_map([], |r| r.get::<_, Option<String>>(0))?;
            Ok(rows.filter_map(Result::ok).flatten().filter(|s| !s.is_empty()).collect())
        });
        read.unwrap_or_else(|e| {
            eprintln!("[dispatcher] database read: {e}");
            Vec::new()
        })
    }

    /// The floor of the round (`server-capacity`'s reading). Without that reading
    /// nothing starts: an open floor would be a guess.
    pub(super) fn floor_verdict(&self, hold: &Value) -> Option<Value> {
        let Some(block) = self.app.services.find::<ResourceBlock>() else {
            return Some(json!({ "reason": not_wired("server-capacity::ResourceBlock"), "kind": "memory", "memoryFirstCardExempt": false }));
        };
        let number = |key: &str| hold[key].as_f64();
        let base = MemoryFloorHold::default();
        let hold = MemoryFloorHold {
            card_gb: number("cardGB").unwrap_or(base.card_gb),
            reserved_gb: number("reservedGB").unwrap_or(0.0),
            reserved_cards: number("reservedCards").unwrap_or(0.0),
            spending_here: hold["spendingHere"] == true,
            our_work_running: hold["ourWorkRunning"] == true,
            floor_gb: number("floorGB"),
        };
        serde_json::to_value(block.verdict(&hold)).ok()
    }

    pub(super) fn is_cli(&self) -> bool {
        cli_runtime(&self.prefs())
    }

    /// The turns in flight, asked of the engine whose thread this is.
    fn running(&self) -> f64 {
        topics_server_dispatcher::engine::current_engine().map_or(0.0, |engine| engine.local_turns() as f64)
    }

    fn meter(&self) -> Option<Arc<CapacityMeter>> {
        let meter = self.app.services.find::<CapacityMeter>();
        if meter.is_none() {
            not_wired("server-capacity::CapacityMeter");
        }
        meter
    }

    /// `computeDispatchCapacity(turns in flight)`.
    pub(super) fn machine_capacity(&self, processes: bool) -> Option<topics_server_capacity::api::CapacityReading> {
        Some(self.meter()?.compute(self.running(), processes, &BudgetKnob::default()))
    }

    pub(super) fn machine_budget_sample(&self) -> Option<Value> {
        let meter = self.meter()?;
        let load = self.app.services.find::<Fleet>().and_then(|fleet| fleet.load());
        let fleet = load.map(|load| capacity::FleetReading {
            core_units: load.core_units,
            scripts_core_units: load.scripts_core_units,
            other_core_units: Some(load.other_core_units),
            other_by_project: Vec::new(),
            mem_gb: load.mem_gb,
            at: Some(load.at),
        });
        let held = self.app.services.find::<MemSignal>().and_then(|signal| signal.held().held_gb);
        let total = host::memory_bytes().map_or(0.0, |(total, _)| total) / 1e9;
        let sample = meter.budget_sample(fleet.as_ref(), held, cpu::machine_cores() as f64, total, self.running());
        Some(json!({
            "cores": sample.cores,
            "totalMemGB": sample.total_mem_gb,
            "ourCoreUnits": sample.our_core_units,
            "otherCoreUnits": sample.other_core_units,
            "ourMemGB": sample.our_mem_gb,
            "availableMemGB": sample.available_mem_gb,
            "running": sample.running,
        }))
    }

    pub(super) fn fleet(&self) -> Option<Arc<Fleet>> {
        let fleet = self.app.services.find::<Fleet>();
        if fleet.is_none() {
            not_wired("server-metering::machine::fleet::Fleet");
        }
        fleet
    }

    fn weights<T>(&self, read: impl FnOnce(&CardLiveWeights) -> Option<T>) -> Option<T> {
        let Some(weights) = self.app.services.find::<Mutex<CardLiveWeights>>() else {
            not_wired("server-tasks::side::cards::live_weight::CardLiveWeights");
            return None;
        };
        let weights = weights.lock().unwrap_or_else(PoisonError::into_inner);
        read(&weights)
    }

    pub(super) fn peaks(&self) -> Arc<Peaks> {
        self.app.services.get::<Peaks>()
    }

    pub(super) fn live_weight(&self, task_id: &str) -> Option<Value> {
        let w = self.weights(|all| all.get(task_id, topics_server_core::js::now_ms()))?;
        Some(json!({ "nowGB": w.mem_mb / MB_PER_GB, "peakGB": w.peak_mb / MB_PER_GB, "samples": w.samples }))
    }

    pub(super) fn last_peak(&self, task_id: &str, min_readings: Option<u32>) -> Option<f64> {
        let min = i64::from(min_readings.unwrap_or(1));
        self.weights(|all| all.last_peak_mb(task_id, min)).map(|mb| mb / MB_PER_GB)
    }

    pub(super) fn check_tree_gb(&self, task_id: &str) -> Option<f64> {
        let trees = self.weights(|all| Some(all.check_trees()))?;
        trees.into_iter().find(|t| t.task_id == task_id).map(|t| t.mem_mb / MB_PER_GB)
    }

    pub(super) fn memory_owners(&self) -> Option<Value> {
        let owners = self.app.services.find::<crate::wire::capacity::Owners>()?;
        serde_json::to_value(owners.latest(&self.app)).ok()
    }

    /// Children admitted a moment ago: the memory reading has not seen them yet.
    pub(super) fn children_just_born(&self) -> Option<u32> {
        let Some(subagents) = self.app.services.find::<topics_server_subagents::Subagents>() else {
            not_wired("server-subagents::Subagents");
            return None;
        };
        u32::try_from(subagents.count_child_births()).ok()
    }

    pub(super) fn slim_delivered_worktree(&self, task_id: &str) -> Option<PortFuture<PortResult<()>>> {
        let Some(runner) = self.app.services.find::<worktrees::GcRunner>() else {
            not_wired("server-worktrees::GcRunner");
            return None;
        };
        let task = task_id.to_string();
        Some(super::runtime::on_thread(move || {
            runner.slim_worktree_of_task(&task);
            Ok(())
        }))
    }
}

