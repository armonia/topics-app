//! What this crate needs from slices owned by other cards. One trait per area.

// --- capacity ---

/// What a throwing dependency said. The reason goes to the log, never to a verdict.
pub type PortError = String;

/// `HeldMemory` of the memory signal (nodes).
#[derive(Clone, Debug, PartialEq)]
pub struct HeldMemory {
    pub measurable: bool,
    pub latest_gb: Option<f64>,
    pub held_gb: Option<f64>,
    pub covered_ms: f64,
}

/// `Omit<MemSample, "at">` of the memory signal (nodes).
#[derive(Clone, Debug, PartialEq)]
pub struct MemReading {
    pub avail_gb: Option<f64>,
    pub swapins: Option<f64>,
    pub compressor_pages: Option<f64>,
    pub page_size: Option<f64>,
    pub swap_used_mb: Option<f64>,
    pub swap_total_mb: Option<f64>,
    pub pressure_level: Option<f64>,
    pub free_mb: Option<f64>,
    pub load1: f64,
}

/// `MemoryFamily` (context): an app outside Topics and the memory it holds.
#[derive(Clone, Debug, PartialEq)]
pub struct MemoryFamily {
    pub name: String,
    pub gb: f64,
    pub procs: u32,
}

/// `MacMemoryPressureCause` (context).
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PressureCause {
    Swap,
    Compressor,
    Pressure,
}

/// `MacMemoryPressureVerdict` (context).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PressureVerdict {
    pub cause: PressureCause,
    pub reason: String,
}

/// Work of a project outside Topics, as the fleet probe reports it (usage).
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectLoad {
    pub project_path: String,
    pub process_count: f64,
    #[serde(rename = "memoryMB")]
    pub memory_mb: f64,
    pub core_units: f64,
}

/// `FleetLoadReading` (usage).
#[derive(Clone, Debug, PartialEq)]
pub struct FleetReading {
    pub core_units: f64,
    pub scripts_core_units: f64,
    pub other_core_units: Option<f64>,
    pub other_by_project: Vec<ProjectLoad>,
    pub mem_gb: f64,
    pub at: Option<f64>,
}

/// `MachineBudgetSample` (usage), without the reservations: capacity never sets them.
#[derive(Clone, Debug, PartialEq)]
pub struct BudgetSample {
    pub cores: f64,
    pub total_mem_gb: f64,
    pub our_core_units: f64,
    pub other_core_units: Option<f64>,
    pub our_mem_gb: f64,
    pub available_mem_gb: Option<f64>,
    pub running: f64,
}

/// The fields of `MachineBudget` (usage) the capacity reads.
#[derive(Clone, Debug, PartialEq)]
pub struct MachineBudget {
    pub cpu_core_units: f64,
    pub usable_core_units: f64,
    pub free_quota_mem_gb: Option<f64>,
}

/// `CardMemWeight` (tasks): the live memory of a card.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardMemWeight {
    pub task_id: String,
    #[serde(rename = "memMB")]
    pub mem_mb: f64,
    #[serde(rename = "peakMB")]
    pub peak_mb: f64,
}

/// A check the governor knows of (review). `queued` has no slot yet.
#[derive(Clone, Debug, PartialEq)]
pub struct CheckRun {
    pub task_id: Option<String>,
    pub queued: bool,
}

/// Constants written in the files of other cards. `parity-capacity.test.ts`
/// compares each one with its source.
pub const MEM_WINDOW_MS: f64 = 120_000.0;
pub const BUDGET_SHARE_MIN: f64 = 0.1;
pub const BUDGET_SHARE_MAX: f64 = 0.95;
pub const BUDGET_SHARE_DEFAULT: f64 = 0.6;
pub const AGENT_COST_FLOOR_MEM_GB: f64 = 4.0;
pub const AGENT_COST_CEILING_MEM_GB: f64 = 6.0;
pub const CHECKS_MEM_FLOOR_DEFAULT_GB: f64 = 3.0;
pub const FALLBACK_ENGINES: [&str; 3] = ["claude", "codex", "jcode"];
pub const HEAVY_QUEUE_ENV: &str = "TOPICS_HEAVY_CHECK_QUEUE";

/// Pure functions of `shared/` and of other slices the capacity reasons with.
pub trait CapacityRules: Send + Sync {
    /// `machineBudget` (usage).
    fn machine_budget(&self, sample: &BudgetSample, share: f64) -> MachineBudget;
    /// `estimatedAgentCost` (usage).
    fn agent_core_cost(&self, recent: &[f64]) -> f64;
    /// `estimatedAgentMemCost` (usage).
    fn agent_mem_cost(&self, recent: &[f64]) -> f64;
    /// `clampGlobalCap` (tasks).
    fn clamp_global_cap(&self, max: f64) -> f64;
    /// `checksMemFloorGB` (context). `None` when it was never set.
    fn checks_mem_floor_gb(&self, written: Option<f64>) -> f64;
    /// `isCiEvidenceCheck` (tasks), on the check's command.
    fn is_ci_evidence(&self, cmd: &str) -> bool;
    /// `runsRemotely` of `remote-check.ts`.
    fn runs_remotely(&self, template: &str, cmd: &str) -> bool;
    /// `formatMemoryOwners` (context).
    fn format_memory_owners(&self, families: &[MemoryFamily]) -> Option<String>;
    /// `parseSwapUsedMB` and `parseSwapTotalMB` (nodes).
    fn swap_used_mb(&self, out: &str) -> Option<f64>;
    fn swap_total_mb(&self, out: &str) -> Option<f64>;
    /// `parsePressureLevel` (context).
    fn pressure_level(&self, out: &str) -> Option<f64>;
}

/// The machine as the other slices measure it.
pub trait CapacityMachine: Send + Sync {
    fn now_ms(&self) -> f64;
    /// `process.platform`.
    fn platform(&self) -> &str;
    /// `machineCores()` (nodes).
    fn cores(&self) -> f64;
    fn total_mem_bytes(&self) -> f64;
    fn load1(&self) -> f64;
    /// `statfs`: block size and blocks available to the user. `None` when unreadable.
    fn disk_blocks(&self, path: &str) -> Option<(f64, f64)>;
    /// `readLinuxAvailableMb()` (context).
    fn linux_available_mb(&self) -> Option<f64>;
    /// `recordServerSpawn` (usage): what was spawned and from where.
    fn record_spawn(&self, kind: &str, site: &str);
    /// A command run for its stdout, `None` when it fails or takes over two seconds.
    fn read_command(&self, argv: &[&str]) -> Option<String> {
        crate::capacity::memory::read_command(argv)
    }
    /// `vm_stat` on the caller's thread, whatever its exit code.
    fn read_vm_stat(&self) -> Option<String> {
        crate::capacity::memory::read_vm_stat_sync()
    }
    /// `fleetLoadSync()` (usage).
    fn fleet(&self) -> Result<Option<FleetReading>, PortError>;
    /// `fleetSessionCoreUnits()` (usage).
    fn session_core_units(&self) -> Result<Vec<f64>, PortError>;
    /// `recentCardMemPeaksGB()` (context).
    fn recent_card_peaks_gb(&self) -> Result<Vec<f64>, PortError>;
    /// `cardMemPeakGB(taskId)` (context).
    fn card_peak_gb(&self, task_id: &str) -> Option<f64>;
    /// `machineCpuPct(fallback)` (nodes).
    fn cpu_pct(&self, fallback: Option<f64>) -> Result<Option<f64>, PortError>;
    /// `cardLiveWeights.checkTrees()` (tasks).
    fn card_weights(&self) -> Vec<CardMemWeight>;
    /// `freezableRuns()` (usage).
    fn check_runs(&self) -> Vec<CheckRun>;
    /// `memoryWaiting()` (review): the card of each check held before its process exists.
    fn checks_held_for_memory(&self) -> Vec<Option<String>>;
}

/// What a dispatch round asks about the machine before admitting a card.
pub trait ResourceBlockSource: Send + Sync {
    fn worktrees_path(&self) -> String;
    fn held_memory(&self) -> Result<HeldMemory, PortError>;
    fn is_cli_runtime(&self) -> bool;
    fn free_disk_gb(&self, path: &str) -> Option<f64>;
    /// `resolveWorktreeDiskFloorGb()` of the settings.
    fn disk_floor_gb(&self) -> f64;
    /// What Topics' own Trash holds, in GB. Asked only once the disk is short.
    fn removed_folders_gb(&self) -> f64 {
        0.0
    }
    fn memory_owners(&self) -> Vec<MemoryFamily> {
        Vec::new()
    }
    /// `None` = the macOS pressure gate is open.
    fn memory_pressure(&self) -> Result<Option<PressureVerdict>, PortError> {
        Ok(None)
    }
}

/// The task fields the reservations read (tasks).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReservedTask {
    pub id: String,
    pub project_id: String,
    pub status: String,
    pub dispatch_weight: Option<String>,
}

/// The attempts table (tasks) and the board, as the reservations need them.
pub trait ReservationSource: Send + Sync {
    /// False without the attempts store: no exemption is then given.
    fn persists(&self) -> bool {
        true
    }
    fn set_reservation(&self, task_id: &str, gb: Option<f64>) -> Result<(), PortError>;
    fn reservation(&self, task_id: &str) -> Result<Option<f64>, PortError>;
    fn reserved_task_ids(&self) -> Result<Vec<String>, PortError>;
    fn task(&self, task_id: &str) -> Result<Option<ReservedTask>, PortError>;
    /// The commands of the board's review checks.
    fn check_commands(&self, project_id: &str) -> Result<Vec<String>, PortError>;
    /// `process.env.TOPICS_HEAVY_CHECK_QUEUE`, empty when unset.
    fn remote_template(&self) -> String;
    fn in_flight(&self, task_id: &str) -> bool;
    fn local_memory_seat_taken(&self) -> bool;
    fn held_memory(&self) -> Result<Option<HeldMemory>, PortError>;
    fn is_cli_runtime(&self) -> bool;
    fn comments(&self, task_id: &str) -> Result<Vec<String>, PortError>;
    /// A comment with author `system` and kind `service`.
    fn add_service_comment(&self, task_id: &str, content: &str) -> Result<(), PortError>;
    fn log(&self, message: &str, error: &str);
}

/// What the card weights read of the sampling (context, tasks).
pub trait CardWeightSource: Send + Sync {
    fn now_ms(&self) -> f64;
    fn check_peak_gb(&self, _task_id: &str) -> Result<Option<f64>, PortError> {
        Ok(None)
    }
    fn live_peak_gb(&self, _task_id: &str, _min_readings: u32) -> Result<Option<f64>, PortError> {
        Ok(None)
    }
    fn warn(&self, message: &str, error: &str) {
        eprintln!("{message} {error}");
    }
}

/// The '*' row of `board_settings` (tasks): engine and fallback order of every board.
pub trait DispatchDefaultsStore {
    fn defaults(&self) -> Result<crate::capacity::defaults::DispatchDefaults, PortError>;
    fn update(&self, patch: crate::capacity::defaults::DispatchDefaultsPatch) -> Result<(), PortError>;
}

// --- overflow ---

/// What a machine reports it has (`server/services/machine-capabilities.ts`, slice `nodes`).
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct MachineCapabilities {
    /// `macos`, `linux`, `windows`, or nothing.
    pub os: Option<String>,
    pub tools: Vec<String>,
    pub secrets: Vec<String>,
}

/// The capability grammar of slice `nodes`.
pub trait NodeCapabilities {
    /// `missingCapabilities`.
    fn missing(&self, capabilities: Option<&MachineCapabilities>, requires: &[String]) -> Vec<String>;
    /// `osOfPlatform`.
    fn os_of_platform(&self, platform: Option<&str>) -> Option<String>;
}

/// `server/services/mac-bridge.ts`, which no slice of `ownership.json` lists.
pub trait CitedAttachments {
    /// `citedCardAttachments`.
    fn cited_card_attachments(&self, text: &str) -> Option<String>;
}

/// `{ provider?, model? }` as `taskModelSelection` splits a stored value.
#[derive(Debug, Clone, Default, PartialEq, serde::Deserialize)]
#[serde(default)]
pub struct ModelSelection {
    pub provider: Option<String>,
    pub model: Option<String>,
}

/// `shared/task-coding-models.ts`, slice `tasks`.
pub trait TaskModels {
    /// `taskModelSelection`.
    fn selection(&self, value: Option<&str>) -> ModelSelection;
    /// `CLAUDE_CODING_PROVIDERS.includes`.
    fn is_claude_provider(&self, provider: &str) -> bool;
}

/// The scopes a dispatched topic asks about.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RouteScope {
    Task,
    TaskSession,
}

/// `TopicsRoute`, without the reason of a direct one: nobody here reads it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TopicsRoute {
    Topics,
    Direct,
    Pending,
}

/// The errors of the model rules (`TaskProviderPendingError` and the refusals).
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct TaskModelError {
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
}

/// `topicsRoute(stored, target, snapshot, scope, modelValue, taskCreatedAt)`.
#[derive(Debug, Clone, Copy)]
pub struct RouteQuestion<'a> {
    pub stored: Option<bool>,
    pub provider: Option<&'a str>,
    pub model: Option<&'a str>,
    pub scope: RouteScope,
    pub model_value: Option<&'a str>,
    pub task_created_at: Option<&'a str>,
}

/// Who runs a dispatched topic: `shared/task-coding-models.ts` and
/// `automaticTaskProvider` of `task-auto-model.ts`, slice `tasks`.
pub trait TopicRoutes: TaskModels {
    /// `ProvidersSnapshot`: handed through, never read here.
    type Snapshot: ?Sized;
    /// `effectiveTopicsRouting`.
    fn effective_routing(&self, stored: Option<bool>, value: Option<&str>, scope: RouteScope, created_at: Option<&str>) -> bool;
    /// `topicsRoute`.
    fn route(&self, question: RouteQuestion<'_>, snapshot: Option<&Self::Snapshot>) -> TopicsRoute;
    /// `taskProviderForModel`.
    fn provider_for_model(&self, value: Option<&str>, snapshot: Option<&Self::Snapshot>, routing: bool) -> Result<String, TaskModelError>;
    /// `automaticTaskProvider`.
    fn automatic_provider(&self, provider: &str, model: Option<&str>, snapshot: Option<&Self::Snapshot>) -> Result<String, TaskModelError>;
    /// `new TaskProviderPendingError(provider)`.
    fn pending(&self, provider: &str) -> TaskModelError;
}

/// The words of a card row (`shared/board-base.ts`, slice `tasks`).
pub trait CardWords {
    /// `isAgentWorking`.
    fn is_agent_working(&self, dispatch_state: Option<&str>) -> bool;
    /// `readTaskWeight` on the text of the column.
    fn weight(&self, raw: Option<&str>) -> Option<String>;
}

/// What a board may be pointed at, of one row of `machines`.
#[derive(Debug, Clone, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardMachine {
    pub id: String,
    pub name: String,
    pub base_url: Option<String>,
}

/// The machine store and the bounded spawn, both of slice `nodes`. `Err` is what Bun throws.
pub trait BoardMachines {
    /// `machines.get`.
    fn get(&self, id: &str) -> Result<Option<BoardMachine>, String>;
    /// `machines.upsertLocal().id`: it writes this machine's row.
    fn upsert_local(&self) -> Result<String, String>;
    /// `spawnBounded(argv, { stderr: "ignore", timeoutMs: SPAWN_TIMEOUT.query })`: exit code and standard output.
    fn query(&self, argv: &[&str]) -> impl std::future::Future<Output = Result<(i32, Vec<u8>), String>> + Send;
}

// --- queues ---

/// The clock, the machine and the process table the heavy-slot broker reads.
/// Memory comes from the capacity sampling, CPU from the machine slice.
pub trait HeavySlotMachine {
    fn now_ms(&self) -> i64;
    fn pressure(&self) -> crate::queues::heavy_slot::HeavyPressure;
    fn alive(&self, pid: i64) -> bool;

    // A simulator boot outlives its command (`queues/simulator_boot.rs`): one
    // boots at a time, and its place stays taken until the watch says it
    // settled. The defaults are a machine with no simulators.
    fn is_simulator_boot(&self, _label: &str) -> bool {
        false
    }
    /// `placeless`: the command runs without a place, after waiting too long or being stopped.
    fn simulator_start(&self, _id: &str, _label: &str, _placeless: bool) {}
    /// The command that asked is over.
    fn simulator_ended(&self, _id: &str) {}
    fn simulator_booting(&self, _id: &str) -> bool {
        false
    }
}

/// What the default heavy-slot machine needs besides the capacity readings.
pub trait HeavySlotHost: CapacityMachine {
    /// `os.freemem()`.
    fn free_mem_bytes(&self) -> f64;
}

/// `scripts/heavy-slot-client.ts`, which no slice lists: the line of the server, over HTTP.
pub trait HeavySlotClient: Send + Sync + 'static {
    type Lease: Send + 'static;
    /// `resolveHeavyBase({ port })`.
    fn resolve_base(&self, port: &str) -> impl std::future::Future<Output = Result<Option<String>, PortError>> + Send;
    /// `acquireHeavySlot`, for the pid of this process. `None` = the command just runs.
    fn acquire(&self, base: &str, label: &str, max_wait_ms: f64) -> impl std::future::Future<Output = Option<Self::Lease>> + Send;
    /// `lease.release()`: it also stops the renewal.
    fn release(&self, lease: Self::Lease) -> impl std::future::Future<Output = ()> + Send;
}

/// What the integration queue asks of the board (tasks), of git and of the CI (worktree).
/// The defaults are the optional dependencies of Bun left out.
///
/// An `Err` where Bun has no `catch` ends the round of the project, and [`IntegrationBoard::crashed`] says so.
pub trait IntegrationBoard: Send + Sync + 'static {
    /// Build the integration commit for these cards, in order, and measure it with the CI.
    fn measure(
        &self,
        project_id: &str,
        task_ids: &[String],
    ) -> impl std::future::Future<Output = Result<crate::queues::integration::IntegrationMeasure, PortError>> + Send;
    /// The usual land, awaited until it settles.
    fn land(&self, project_id: &str, task_id: &str) -> impl std::future::Future<Output = Result<(), PortError>> + Send;
    /// Back to the agent with `why`, intent kept.
    fn bounce(&self, project_id: &str, task_id: &str, why: &str) -> impl std::future::Future<Output = Result<(), PortError>> + Send;
    /// Is the card still waiting for this? Read before every step.
    fn still_wanted(&self, project_id: &str, task_id: &str) -> Result<bool, PortError>;
    /// A card whose own delivery has no green bar is measured alone.
    fn solo(&self, _project_id: &str, _task_id: &str) -> Result<bool, PortError> {
        Ok(false)
    }
    /// The phase stops for this card and a person decides. `None` = nobody to ask: a note instead.
    fn give_up(&self, _project_id: &str, _task_id: &str, _why: &str) -> Option<Result<(), PortError>> {
        None
    }
    /// Is [`IntegrationBoard::abandon`] there? The queue logs before it calls it.
    fn abandons(&self) -> bool {
        false
    }
    /// A landed card the board could not measure, round after round: its mark is closed.
    fn abandon(&self, _project_id: &str, _task_id: &str, _why: &str) -> Result<(), PortError> {
        Ok(())
    }
    /// A card the queue stops waiting for, called once as it leaves the lane.
    fn dropped(&self, _project_id: &str, _task_id: &str) {}
    fn note(&self, _task_id: &str, _text: &str) {}
    /// A card measured green and still wanted: the `ci_green` mark.
    fn on_green(&self, _task_id: &str) {}
    fn log(&self, _line: &str) {}
    /// True when the repo's merge queue is certainly on: its merge group is the measure.
    fn via_merge_queue(&self, _project_id: &str, _task_id: &str) -> impl std::future::Future<Output = Result<bool, PortError>> + Send {
        async { Ok(false) }
    }
    /// True when the card's work is already on main through its merged pull request.
    fn already_merged(&self, _project_id: &str, _task_id: &str) -> impl std::future::Future<Output = Result<bool, PortError>> + Send {
        async { Ok(false) }
    }
    /// The cards are already on main: the measure reads main as it is.
    fn landed(&self) -> bool {
        false
    }
    /// Who broke a red landed batch of more than one card. `None` = no answer.
    fn bisect(
        &self,
        _project_id: &str,
        _task_ids: &[String],
        _why: &str,
    ) -> impl std::future::Future<Output = Result<Option<crate::queues::integration::Guilty>, PortError>> + Send {
        async { Ok(None) }
    }
    /// The round ended on an error nobody catches: an unhandled rejection in Bun.
    fn crashed(&self, project_id: &str, error: &str) {
        eprintln!("[integration] {project_id}: {error}");
    }
}

/// `TurnEndInfo` (providers), the fields the late lane reads.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct TurnEnd {
    pub end: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// The words and the rules of a turn's end: `providers/stop-reason.ts` (providers),
/// and `cancelled-notice.ts`, `abort-cause.ts`, `final-text-tail.ts`, which no slice lists.
pub trait TurnEndRules {
    /// `classifyTurnError(error, "provider-error")`.
    fn classify(&self, error: &str) -> TurnEnd;
    /// `avvisoPerTurno(info, { haProdotto: true, riprendeDaSolo })`.
    fn notice(&self, info: &TurnEnd, resumes: bool) -> Option<String>;
    /// `resumesByItself`. `direct_answer` reads the database: only when it is needed.
    fn resumes_by_itself(&self, cause: Option<&str>, blocks: &[serde_json::Value], direct_answer: &dyn Fn() -> bool) -> bool;
    /// `outageCutNotResent`.
    fn outage_cut_not_resent(&self, cause: Option<&str>, blocks: &[serde_json::Value], direct_answer: &dyn Fn() -> bool) -> bool;
    /// `isWantedStop`.
    fn is_wanted_stop(&self, cause: Option<&str>) -> bool;
    /// `missingFinalText`; empty when the row lacks nothing.
    fn missing_final_text(&self, content: &str, blocks: &[serde_json::Value], final_text: &str) -> String;
}

/// The row of a closed turn as the database has it (chat).
#[derive(Debug, Clone, Default, PartialEq, serde::Deserialize)]
#[serde(default)]
pub struct ClosedRow {
    pub content: Option<String>,
    pub thinking: Option<String>,
    pub blocks: Option<Vec<serde_json::Value>>,
}

/// The turn of the chat route a late answer grows (chat): its row, its text, its
/// timeline and its throttled write.
pub trait LateTurn {
    fn now_ms(&self) -> i64 {
        topics_server_core::js::now_ms()
    }
    fn session_key(&self) -> &str;
    fn topic_id(&self) -> Option<&str>;
    /// The turn's own row, born after the lane.
    fn row_id(&self) -> String;
    fn direct_answer(&self) -> bool;
    fn is_closed(&self) -> bool;
    fn read_row(&self) -> Result<Option<ClosedRow>, PortError>;
    fn blocks(&self) -> Vec<serde_json::Value>;
    fn set_blocks(&mut self, blocks: Vec<serde_json::Value>);
    fn push_block(&mut self, block: serde_json::Value);
    /// The size of `JSON.stringify(blocks)`, which the throttle reads.
    fn set_blocks_bytes(&mut self, bytes: usize);
    fn content(&self) -> String;
    fn set_content(&mut self, content: String);
    fn thinking(&self) -> String;
    fn set_thinking(&mut self, thinking: String);
    fn append_text_block(&mut self, text: &str);
    fn append_thinking_block(&mut self, text: &str);
    /// The throttled write of content, thinking and blocks; `force` writes now.
    fn save(&mut self, force: bool) -> Result<(), PortError>;
    /// A frame for the chat's clients.
    fn broadcast(&mut self, frame: serde_json::Value);
    /// The whole final text the end message carries.
    fn final_text(&self, message: &serde_json::Value) -> Option<String>;
    /// Deltas between two saves.
    fn save_every(&self) -> u64;
    fn on_open(&mut self);
    fn on_close(&mut self);
    fn warn(&mut self, line: &str, error: Option<&str>) {
        eprintln!("{line} {}", error.unwrap_or_default());
    }
}
