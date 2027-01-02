//! What only the dispatcher reads from `server-capacity`: the no-check
//! reservations, the measured card weights and the reading of the resource
//! floor. Neighbours are looked up at each call. These run on the dispatcher's
//! own thread too, so a write never blocks on the caller's runtime directly.

use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};

use serde_json::{json, Value};
use topics_server_capacity::api::{CardWeightMeter, FileCardWeightStore, MemoryFloorHold, NoCheckLedger, NoCheckReservations, ResourceFloorVerdict};
use topics_server_capacity::ports::{
    MemoryFamily,
    CardWeightSource, HeldMemory, PortError, PressureCause, PressureVerdict, ReservationSource, ReservedTask, ResourceBlockSource,
};
use topics_server_core::js;
use topics_server_core::rusqlite::{self, Connection};
use topics_server_dispatcher::api::Dispatch;
use topics_server_dispatcher::engine::Handle as Dispatcher;
use topics_server_fleet::nodes::mem_signal::{MemSignal, MEM_SAMPLE_GAP_MS};
use topics_server_prompt::memory_gate as gate;
use topics_server_shared::services::app_settings::{get_app_settings, AppSettings};
use topics_server_tasks::side::cards::live_weight::CardLiveWeights;
use topics_server_tasks::side::runs::attempts;
use topics_server_tasks::AddCommentArgs;

use super::rules::Rules;
use super::Peaks;
use crate::wire::tasks::Board;
use crate::App;

const NO_BOARD: &str = "not wired: server-tasks::TaskService";
const NO_SIGNAL: &str = "not wired: server-fleet::nodes::mem_signal::MemSignal";

pub(super) fn install(app: &Arc<App>) {
    let ledger = Arc::new(Mutex::new(NoCheckLedger::default()));
    let reservations = NoCheckReservations::new(ledger.clone(), Arc::new(Reservations { app: app.clone() }), Arc::new(Rules));
    let store = FileCardWeightStore(super::peaks::app_data_dir(app).join("data/card-weights.json"));
    let weights = CardWeightMeter::new(Box::new(Weights { app: app.clone() }), Some(Box::new(store)));
    app.services.put(ledger);
    app.services.put(Arc::new(reservations));
    app.services.put(Arc::new(Mutex::new(weights)));
    app.services.put(Arc::new(ResourceBlock { app: app.clone() }));
    app.services.put(Arc::new(super::Owners::default()));
}

fn settings(app: &App) -> Result<AppSettings, PortError> {
    app.ctx.db.read_blocking(|c| Ok(get_app_settings(c))).map_err(|e| e.to_string())
}

/// `resolveAgentRuntime() === "cli"`: the setting, else the variable, else
/// `topics`; an unknown word is `cli`.
fn cli_runtime(app: &App) -> bool {
    let written = settings(app).ok().and_then(|s| s.agent_runtime).or_else(|| std::env::var("TOPICS_AGENT_RUNTIME").ok());
    is_cli(written.as_deref().unwrap_or(""))
}

fn is_cli(written: &str) -> bool {
    let runtime = written.trim().to_lowercase();
    !runtime.is_empty() && !matches!(runtime.as_str(), "topics" | "jcode")
}

fn held_memory(app: &App) -> Result<HeldMemory, PortError> {
    let held = app.services.find::<MemSignal>().ok_or(NO_SIGNAL)?.held();
    Ok(HeldMemory { measurable: held.measurable, latest_gb: held.latest_gb, held_gb: held.held_gb, covered_ms: held.covered_ms })
}

// ── No-check reservations ──

struct Reservations {
    app: Arc<App>,
}

impl Reservations {
    fn board(&self) -> Result<Arc<Board>, PortError> {
        self.app.services.find::<Board>().ok_or_else(|| NO_BOARD.to_string())
    }

    fn read<T>(&self, f: impl FnOnce(&Connection) -> topics_server_tasks::Result<T>) -> Result<T, PortError> {
        let answer = self.app.ctx.db.read_blocking(|c| Ok(f(c))).map_err(|e| e.to_string())?;
        answer.map_err(|e| e.message)
    }

    /// One write on a thread of its own: the caller may be inside a runtime.
    fn write(&self, f: impl FnOnce(&Connection) -> topics_server_tasks::Result<()> + Send + 'static) -> Result<(), PortError> {
        if Board::writing() {
            return Err("a reservation cannot be written inside a write of the board".into());
        }
        let runtime = tokio::runtime::Handle::try_current().map_err(|e| e.to_string())?;
        let db = self.app.ctx.db.clone();
        let write = move || runtime.block_on(db.write(move |c| Ok(f(c))));
        let written = topics_server_core::off_the_loop(|| std::thread::scope(|scope| scope.spawn(write).join()));
        let written = written.map_err(|_| "a database job panicked".to_string())?.map_err(|e| e.to_string())?;
        written.map_err(|e| e.message)
    }

    fn detail(&self, task_id: &str) -> Result<Value, PortError> {
        let detail = self.board()?.read(|svc| svc.get(task_id, None)).map_err(|e| e.message)?;
        serde_json::to_value(detail).map_err(|e| e.to_string())
    }
}

impl ReservationSource for Reservations {
    fn set_reservation(&self, task_id: &str, gb: Option<f64>) -> Result<(), PortError> {
        let task = task_id.to_string();
        self.write(move |c| attempts::set_no_local_checks_reservation(c, &task, gb))
    }

    fn reservation(&self, task_id: &str) -> Result<Option<f64>, PortError> {
        self.read(|c| attempts::no_local_checks_reservation(c, task_id))
    }

    fn reserved_task_ids(&self) -> Result<Vec<String>, PortError> {
        self.read(attempts::no_local_checks_reservation_task_ids)
    }

    fn task(&self, task_id: &str) -> Result<Option<ReservedTask>, PortError> {
        let detail = self.detail(task_id)?;
        let task = &detail["task"];
        if task.is_null() {
            return Ok(None);
        }
        let text = |key: &str| task[key].as_str().map(str::to_string);
        Ok(Some(ReservedTask {
            id: text("id").unwrap_or_default(),
            project_id: text("projectId").unwrap_or_default(),
            status: text("status").unwrap_or_default(),
            dispatch_weight: text("dispatchWeight"),
        }))
    }

    fn check_commands(&self, project_id: &str) -> Result<Vec<String>, PortError> {
        let settings = self.board()?.read(|svc| svc.get_board_settings(project_id)).map_err(|e| e.message)?;
        Ok(settings["reviewChecks"].as_array().into_iter().flatten().filter_map(|c| c["cmd"].as_str().map(str::to_string)).collect())
    }

    fn remote_template(&self) -> String {
        std::env::var("TOPICS_HEAVY_CHECK_QUEUE").unwrap_or_default()
    }

    /// Without a dispatcher nothing is launched by this process.
    fn in_flight(&self, task_id: &str) -> bool {
        self.app.services.find::<Dispatcher>().is_some_and(|d| d.is_in_flight(task_id))
    }

    fn local_memory_seat_taken(&self) -> bool {
        // Unknown reads as taken: no exemption is given on a guess.
        self.app.services.find::<Dispatcher>().and_then(|d| d.call(|e| e.local_memory_seat_taken())).unwrap_or(true)
    }

    fn held_memory(&self) -> Result<Option<HeldMemory>, PortError> {
        held_memory(&self.app).map(Some)
    }

    fn is_cli_runtime(&self) -> bool {
        cli_runtime(&self.app)
    }

    fn comments(&self, task_id: &str) -> Result<Vec<String>, PortError> {
        let detail = self.detail(task_id)?;
        Ok(detail["comments"].as_array().into_iter().flatten().filter_map(|c| c["content"].as_str().map(str::to_string)).collect())
    }

    fn add_service_comment(&self, task_id: &str, content: &str) -> Result<(), PortError> {
        let board = self.board()?;
        let comment = AddCommentArgs {
            task_id: task_id.into(),
            author: "system".into(),
            kind: Some("service".into()),
            content: content.into(),
            ..Default::default()
        };
        if Board::writing() {
            return Err("a comment cannot be written inside a write of the board".into());
        }
        let runtime = tokio::runtime::Handle::try_current().map_err(|e| e.to_string())?;
        let write = || {
            let _entered = runtime.enter();
            board.write(move |svc| svc.add_comment(&comment).map(drop))
        };
        let written = topics_server_core::off_the_loop(|| std::thread::scope(|scope| scope.spawn(write).join()));
        written.map_err(|_| "a database job panicked".to_string())?.map_err(|e| e.message)
    }

    fn log(&self, message: &str, error: &str) {
        eprintln!("[capacity] {message}: {error}");
    }
}

// ── Card weights ──

struct Weights {
    app: Arc<App>,
}

impl CardWeightSource for Weights {
    fn now_ms(&self) -> f64 {
        js::now_ms() as f64
    }

    fn check_peak_gb(&self, task_id: &str) -> Result<Option<f64>, PortError> {
        Ok(self.app.services.get::<Peaks>().peak_gb(task_id))
    }

    fn live_peak_gb(&self, task_id: &str, min_readings: u32) -> Result<Option<f64>, PortError> {
        let weights = self.app.services.find::<Mutex<CardLiveWeights>>().ok_or("not wired: server-tasks::CardLiveWeights")?;
        let peak = weights.lock().unwrap_or_else(PoisonError::into_inner).last_peak_mb(task_id, i64::from(min_readings));
        Ok(peak.map(|mb| mb / topics_server_tasks::pure::card_live_weight::MB_PER_GB))
    }
}

// ── Resource floor ──

/// The reading of one dispatch round (`createDispatchResourceBlockFromInputs`).
pub(crate) struct ResourceBlock {
    app: Arc<App>,
}

impl ResourceBlock {
    /// The reading the reconciler asks for (`late.resourceBlock`): one card, on top of work already running.
    pub(crate) fn preview_hold() -> MemoryFloorHold {
        MemoryFloorHold { card_gb: topics_server_capacity::ports::AGENT_COST_FLOOR_MEM_GB, our_work_running: true, ..MemoryFloorHold::default() }
    }

    /// Why no card starts now, if anything says so. Blocks: not for async threads.
    pub(crate) fn verdict(&self, hold: &MemoryFloorHold) -> ResourceFloorVerdict {
        topics_server_capacity::api::dispatch_resource_block(self, &Rules, hold)
    }

    fn swap_history() -> &'static Mutex<gate::SwapHistory> {
        static HISTORY: std::sync::OnceLock<Mutex<gate::SwapHistory>> = std::sync::OnceLock::new();
        HISTORY.get_or_init(Default::default)
    }
}

/// `clampInto` of `shared/worktree-settings.ts`.
fn clamp(value: Option<f64>, min: i64, max: i64, fallback: f64) -> f64 {
    value.filter(|v| v.is_finite()).map_or(fallback, |v| (v + 0.5).floor().clamp(min as f64, max as f64))
}

/// A macOS memory reading for the admission gate, judged by the real verdict.
/// `None` clears it.
pub(in crate::wire) fn stage_mac_reading(app: &Arc<App>, reading: Option<Value>) -> Value {
    let staged = reading.map(|r| {
        let mut reading: gate::PressureReading = serde_json::from_value(r).unwrap_or_default();
        reading.platform = "darwin".into();
        reading
    });
    gate::stage_pressure_reading(staged.clone());
    let verdict = staged.as_ref().and_then(|r| {
        gate::pressure_verdict(r, &settings(app).map(|s| thresholds(&s)).unwrap_or_default())
    });
    json!({ "ok": true, "staged": staged.is_some(), "cause": verdict.as_ref().map(|v| &v.cause), "reason": verdict.as_ref().map(|v| &v.reason) })
}

fn thresholds(s: &AppSettings) -> gate::PressureThresholds {
    let standard = gate::PressureThresholds::default();
    let dial = |written: &Option<Value>, range: (i64, i64), fallback| clamp(written.as_ref().and_then(Value::as_f64), range.0, range.1, fallback);
    gate::PressureThresholds {
        pressure_level: dial(&s.mem_gate_pressure_level, gate::MEM_GATE_PRESSURE_LEVEL_RANGE, standard.pressure_level),
        free_mb: dial(&s.mem_gate_free_mb, gate::MEM_GATE_FREE_MB_RANGE, standard.free_mb),
        compressor_pct: dial(&s.mem_gate_compressor_pct, gate::MEM_GATE_COMPRESSOR_PCT_RANGE, standard.compressor_pct),
        swap_growth_mb: dial(&s.mem_gate_swap_growth_mb, gate::MEM_GATE_SWAP_GROWTH_MB_RANGE, standard.swap_growth_mb),
        swap_growth_min: dial(&s.mem_gate_swap_growth_min, gate::MEM_GATE_SWAP_GROWTH_MIN_RANGE, standard.swap_growth_min),
    }
}

impl ResourceBlockSource for ResourceBlock {
    fn worktrees_path(&self) -> String {
        let written = settings(&self.app).ok().and_then(|s| s.worktree_root);
        let env = topics_server_worktrees::cleanup::disk::process_env;
        topics_server_worktrees::cleanup::worktree_root_dir(&env, written.as_deref()).to_string_lossy().into_owned()
    }

    fn held_memory(&self) -> Result<HeldMemory, PortError> {
        // The e2e server pins its memory: the RAM of a loaded runner must not decide a chip.
        if std::env::var("TOPICS_E2E").is_ok_and(|v| v == "1") {
            return Ok(HeldMemory { measurable: false, latest_gb: None, held_gb: None, covered_ms: 0.0 });
        }
        held_memory(&self.app)
    }

    fn is_cli_runtime(&self) -> bool {
        cli_runtime(&self.app)
    }

    /// The fullest volume among the worktree roots, the past ones included.
    fn free_disk_gb(&self, path: &str) -> Option<f64> {
        let column = |c: &Connection, sql: &str| -> rusqlite::Result<Vec<String>> {
            c.prepare(sql)?.query_map([], |r| r.get::<_, String>(0))?.collect()
        };
        // A store that cannot be listed counts as empty, as in Bun.
        let rows = self.app.ctx.db.read_blocking(|c| column(c, "SELECT abs_path FROM worktrees")).unwrap_or_default();
        let slugs: HashSet<String> =
            self.app.ctx.db.read_blocking(|c| column(c, "SELECT slug FROM projects")).unwrap_or_default().into_iter().collect();
        topics_server_worktrees::cleanup::node_worktree_free_gb(Path::new(path), &rows, &slugs)
    }

    fn disk_floor_gb(&self) -> f64 {
        let bounds = topics_server_worktrees::lifecycle::DISK_FLOOR_GB;
        let written = settings(&self.app).ok().and_then(|s| s.worktree_disk_floor_gb.as_ref().and_then(Value::as_f64));
        clamp(written, bounds.min as i64, bounds.max as i64, bounds.default as f64)
    }

    /// The sizes written on the cards of the entries: no folder is walked here.
    /// In GB of 2^30, as the Settings section adds them up.
    fn removed_folders_gb(&self) -> f64 {
        let dir = topics_server_worktrees::api::own_trash_dir(&topics_server_worktrees::cleanup::disk::process_env);
        let bytes: u64 = topics_server_worktrees::api::own_trash_entries(&dir).iter().map(|(_, entry)| entry.bytes).sum();
        bytes as f64 / f64::from(1_u32 << 30)
    }

    fn memory_owners(&self) -> Vec<MemoryFamily> {
        let families = self.app.services.find::<super::Owners>().map(|owners| owners.latest(&self.app)).unwrap_or_default();
        families.into_iter().map(|f| MemoryFamily { name: f.name, gb: f.gb, procs: u32::try_from(f.procs).unwrap_or(u32::MAX) }).collect()
    }

    fn memory_pressure(&self) -> Result<Option<PressureVerdict>, PortError> {
        let platform = topics_server_fleet::machine::host::platform();
        let thresholds = thresholds(&settings(&self.app)?);
        let verdict = match gate::staged_pressure_reading() {
            Some(staged) => gate::pressure_verdict(&staged, &thresholds),
            None if platform != "darwin" => None,
            None => {
                let samples: Vec<topics_server_prompt::ports::MemSample> = self
                    .app
                    .services
                    .find::<MemSignal>()
                    .ok_or(NO_SIGNAL)?
                    .samples()
                    .iter()
                    .filter_map(|s| serde_json::to_value(s).ok().and_then(|v| serde_json::from_value(v).ok()))
                    .collect();
                let total = topics_server_fleet::machine::host::memory_bytes().map(|(total, _)| total);
                let mut history = Self::swap_history().lock().unwrap_or_else(PoisonError::into_inner);
                gate::pressure_from_samples(&samples, js::now_ms() as f64, platform, total, &thresholds, Some(&mut history), MEM_SAMPLE_GAP_MS)
            }
        };
        Ok(verdict.map(|v| PressureVerdict {
            cause: match v.cause {
                "swap" => PressureCause::Swap,
                "compressor" => PressureCause::Compressor,
                _ => PressureCause::Pressure,
            },
            reason: v.reason,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dial_is_rounded_into_its_range_and_an_unset_one_keeps_the_default() {
        assert_eq!((clamp(None, 1, 500, 12.0), clamp(Some(f64::NAN), 1, 500, 12.0)), (12.0, 12.0));
        assert_eq!((clamp(Some(0.0), 1, 500, 12.0), clamp(Some(900.0), 1, 500, 12.0), clamp(Some(20.5), 1, 500, 12.0)), (1.0, 500.0, 21.0));
    }

    #[test]
    fn only_the_native_runtimes_are_not_processes() {
        assert!(!is_cli("") && !is_cli(" Topics ") && !is_cli("jcode"));
        assert!(is_cli("cli") && is_cli("something else"));
    }
}
