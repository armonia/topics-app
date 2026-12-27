//! Ports of `memory_gate`: what the memory readings need from other areas.

use serde_json::Value;

/// The platform readings of `lib/available-memory.ts`.
pub trait AvailableMemoryDeps {
    /// `os.platform()`: `linux`, `darwin`, `win32`.
    fn platform(&self) -> &str;
    fn read(&self, path: &str) -> Option<String>;
    /// `vm_stat` stdout when it exits 0 within 2 s (`lib/bounded-spawn.ts`).
    fn read_vm_stat(&self) -> Option<String>;
    /// `os.freemem()`, asked on Windows only.
    fn free_bytes(&self) -> Option<f64>;
}

/// What the card price list reads from the machine and from `lib/card-live-weight.ts`.
pub trait CardPeakPorts: Send + Sync {
    /// `os.totalmem()`.
    fn total_mem_bytes(&self) -> f64;
    /// `cardLiveWeights.noteCheckTree`.
    fn note_check_tree(&self, task_id: &str, mb: Option<f64>);
    /// `cardLiveWeights.checkPeakMB`.
    fn check_peak_mb(&self, task_id: &str) -> Option<f64>;
    /// `cardLiveWeights.checkTreeMB`.
    fn check_tree_mb(&self, task_id: &str) -> Option<f64>;
    /// `getDescendantPids` (`lib/process-tree.ts`), the root included as there.
    fn descendant_pids(&self, pid: i64) -> Vec<i64>;
    /// `procFootprintKB` (`lib/fleet-usage.ts`).
    fn proc_footprint_kb(&self, pid: i64) -> Option<f64>;
}

/// The fields of `parseVmStat` of `services/dispatch-capacity.ts` the history reads.
#[derive(Debug, Clone, Default)]
pub struct DarwinVmStat {
    pub avail_gb: Option<f64>,
    pub page_size: Option<f64>,
    pub compressor_pages: Option<f64>,
    pub swapins: Option<f64>,
}

/// What `Runner` of `lib/machine-probe-env.ts` answers.
#[derive(Debug, Clone)]
pub struct RunResult {
    pub missing: bool,
    pub timed_out: bool,
    pub code: Option<i64>,
    pub stdout: String,
}

/// The sources of `lib/memory-history-read.ts`.
pub trait MemoryReadPorts {
    /// `process.platform`.
    fn platform(&self) -> &str;
    /// `None`: the run itself failed.
    fn run(&self, argv: &[&str]) -> Option<RunResult>;
    fn read_file(&self, path: &str) -> Option<String>;
    fn loadavg(&self) -> Vec<f64>;
    fn total_mem_bytes(&self) -> f64;
    /// `VM_STAT_BIN` and `SYSCTL_BIN` of `services/dispatch-capacity.ts`.
    fn vm_stat_bin(&self) -> String;
    fn sysctl_bin(&self) -> String;
    /// `parseVmStat` of `services/dispatch-capacity.ts`.
    fn parse_vm_stat(&self, text: &str) -> DarwinVmStat;
    /// `parseSwapUsedMB` of `services/mem-signal.ts`.
    fn parse_swap_used_mb(&self, text: &str) -> Option<f64>;
}

/// The fields of `MemSample` of `services/mem-signal.ts` the macOS gate reads.
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MemSample {
    pub at: f64,
    #[serde(rename = "availGB")]
    pub avail_gb: Option<f64>,
    pub compressor_pages: Option<f64>,
    pub page_size: Option<f64>,
    #[serde(rename = "swapUsedMB")]
    pub swap_used_mb: Option<f64>,
    #[serde(rename = "swapTotalMB")]
    pub swap_total_mb: Option<f64>,
    pub pressure_level: Option<f64>,
}

/// The fields of a board card the memory queue reads (`QueueCard` of `services/tasks`).
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct QueueCard {
    pub id: String,
    pub project_id: String,
    pub text: String,
    pub priority: f64,
    pub created_at: String,
    pub queueable: bool,
    pub dispatch_weight: Option<Value>,
}

/// The readers of the memory queue snapshot: the task service, the dispatcher and the meters.
pub trait MemoryQueuePorts {
    fn queue_cards(&self, ids: &[String]) -> Result<Vec<QueueCard>, String>;
    fn active_task_ids(&self) -> Result<Vec<String>, String>;
    fn waiter_ids(&self) -> Result<Vec<String>, String>;
    fn can_wait(&self, task: &QueueCard) -> Result<bool, String>;
    fn board_order(&self, project_ids: &[String]) -> Result<Vec<String>, String>;
    /// `(freeGB, at)`; `None` when there is no reader or it threw.
    fn memory_reading(&self) -> Option<(Option<f64>, Option<i64>)>;
    /// `heldMemory()?.latestGB`.
    fn held_latest_gb(&self) -> Option<f64>;
    fn memory_history(&self) -> Result<Vec<crate::memory_gate::HistoryPoint>, String>;
    /// `(label, gb)`.
    fn memory_consumers(&self) -> Result<Vec<(String, f64)>, String>;
    fn cost_gb(&self, task: Option<&QueueCard>) -> Result<f64, String>;
    fn start_gb(&self) -> Result<f64, String>;
}

/// The dispatcher's side of "start anyway" (`services/dispatch-memory-start.ts`).
/// `T` is the dispatcher's card.
pub trait MemoryStartPorts {
    type Task;
    fn get_task(&self, project_id: &str, task_id: &str) -> Result<Option<Self::Task>, String>;
    fn status<'a>(&self, task: &'a Self::Task) -> &'a str;
    fn is_in_flight(&self, task_id: &str) -> bool;
    fn is_remote_task(&self, task: &Self::Task) -> bool;
    fn is_memory_waiter(&self, task: &Self::Task) -> bool;
    fn local_memory_seat_taken(&self) -> bool;
    fn checks_running(&self) -> i64;
    /// Blocks until the dispatch round is over.
    fn dispatch(&self, project_id: &str) -> Result<(), String>;
    fn notify_queue(&self);
}

/// What the hourly footprint watch needs from fleet usage, settings and the task service.
pub trait FootprintPorts {
    /// `process.platform`.
    fn platform(&self) -> &str;
    /// `snapshot()` of `lib/fleet-usage.ts`.
    fn snapshot(&self) -> Vec<PsRow>;
    /// `resolveFleetRoots(rows, process.pid)`: `(kind, pid)`.
    fn fleet_roots(&self, rows: &[PsRow]) -> Vec<(String, i64)>;
    fn responsible_pid(&self, pid: i64) -> Option<i64>;
    fn proc_footprint_kb(&self, pid: i64) -> Option<f64>;
    /// `topicsCheck.investigation.boardId` of the app settings.
    fn investigation_board_id(&self) -> Option<String>;
    /// `svc.findOpenTwin`: the id of the open card.
    fn find_open_twin(&self, project_id: &str, fingerprint: &str) -> Result<Option<String>, String>;
    /// `svc.addComment`, with the object Bun passes.
    fn add_comment(&self, input: Value) -> Result<(), String>;
    /// `svc.create`, then the new card for `emit`.
    fn create_task(&self, input: Value) -> Result<Value, String>;
    fn emit(&self, task: Value);
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(default)]
pub struct PsRow {
    pub pid: i64,
    pub ppid: i64,
    pub command: String,
}

/// The `ps` reading of the memory owners (`services/memory-owners-probe.ts`).
pub trait MemoryOwnersPorts: Send + Sync {
    /// `ps -Ao pid=,ppid=,rss=,command=` with a 4 s deadline (`lib/bounded-capture.ts`).
    fn read_ps(&self) -> Option<String>;
    fn responsible_pid(&self, pid: i64) -> Option<i64>;
    fn proc_footprint_kb(&self, pid: i64) -> Option<f64>;
    fn our_markers(&self) -> Vec<String>;
    fn now_ms(&self) -> i64 {
        crate::jsx::now_ms()
    }
}
