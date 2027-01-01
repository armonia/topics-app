//! The two brakes of the pre-review checks that do not live in the command: the
//! memory floor of the runner (`serverChecksMemoryFloor`) and the swap brake of
//! the governor's beat (`boot/governor.ts`).

use std::sync::{Arc, OnceLock};

use topics_server_capacity::api::pressure_off;
use topics_server_fleet::nodes::mem_signal::MemSignal;
use topics_server_review::api::checks as checks_api;
use topics_server_review::ports::checks as cp;
use topics_server_review::ports::checks::{Processes, RunRegistry};

use super::{on_board, ReviewHost};
use crate::wire::tasks::Board;
use crate::App;

/// A free-memory reading to use instead of the memory window's. Found in the
/// registry only where one was staged: off macOS the window is never trusted.
#[derive(Clone)]
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) struct HeldReading(pub Arc<dyn Fn() -> Option<cp::HeldMemory> + Send + Sync>);

/// The load per core to use instead of this machine's.
#[cfg(test)]
pub(crate) struct LoadReading(pub f64);

/// A machine with room, whatever the test runner is doing: on a loaded one the
/// checks of a test would wait for minutes before they start.
#[cfg(test)]
pub(crate) fn stage_room(app: &App) {
    let held = cp::HeldMemory { measurable: true, latest_gb: Some(64.0), held_gb: Some(64.0), covered_ms: 120_000.0 };
    app.services.swap(Arc::new(HeldReading(Arc::new(move || Some(held.clone())))));
    app.services.swap(Arc::new(LoadReading(0.0)));
}

/// When this process started, for the boot grace of the swap valve.
pub(super) fn started_at() -> i64 {
    static STARTED: OnceLock<i64> = OnceLock::new();
    *STARTED.get_or_init(topics_server_core::js::now_ms)
}

/// `checks_mem_floor_gb` of the `'*'` row; the default when it was never written.
fn floor_gb(app: &App) -> Option<f64> {
    let written = app.ctx.db.read_blocking(|c| {
        use topics_server_core::rusqlite::OptionalExtension;
        c.query_row("SELECT checks_mem_floor_gb FROM board_settings WHERE project_id = '*'", [], |r| r.get::<_, Option<f64>>(0)).optional()
    });
    written.ok().map(|row| topics_server_prompt::memory_gate::checks_mem_floor_gb(row.flatten()))
}

/// The floor every check command of this server waits on. The readings are taken
/// at every poll: the memory window the capacity beat feeds, the setting, the load.
pub(crate) fn memory_floor(app: &Arc<App>) -> checks_api::MemoryFloor {
    let weak = Arc::downgrade(app);
    let signal = {
        let weak = weak.clone();
        move || weak.upgrade()?.services.find::<MemSignal>()
    };
    let held = {
        let signal = signal.clone();
        Arc::new(move || {
            signal().map(|s| {
                let held = s.held();
                cp::HeldMemory { measurable: held.measurable, latest_gb: held.latest_gb, held_gb: held.held_gb, covered_ms: held.covered_ms }
            })
        })
    };
    let swap = Arc::new(move || signal().map(|s| review_verdict(&s.swap())));
    let floor = Arc::new(move || floor_gb(&*weak.upgrade()?));
    let load = Arc::new(|| {
        let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
        topics_server_fleet::machine::host::load_average().map(|load| load / cores as f64)
    });
    let mut memory = checks_api::server_checks_memory_floor(held, swap, floor, load, started_at());
    // `TOPICS_HEAVY_SLOT_PRESSURE=off` (the tests): a round of checks answers the same on a
    // loaded runner, where a delivery otherwise waits out the 120 s memory window and the load.
    if pressure_off() {
        memory.held = Arc::new(|| Some(cp::HeldMemory::default()));
    }
    if let Some(staged) = app.services.find::<HeldReading>() {
        memory.held = staged.0.clone();
    }
    #[cfg(test)]
    if let Some(staged) = app.services.find::<LoadReading>() {
        memory.load_per_core = Some(Arc::new(move || Some(staged.0)));
    }
    memory
}

fn review_verdict(v: &topics_server_fleet::nodes::mem_signal::SwapVerdict) -> cp::SwapVerdict {
    cp::SwapVerdict {
        sustained: v.sustained,
        pages_read_back_per_s: v.pages_read_back_per_s,
        debt_gb_per_min: v.debt_gb_per_min,
        swap_pct: v.swap_pct,
        covered_ms: v.covered_ms,
    }
}

/// The brake that, under sustained swap, interrupts the youngest heavy round of
/// checks. One per beat loop: it remembers the episode.
pub(crate) struct SwapBeat {
    app: Arc<App>,
    brake: checks_api::SwapBrake,
}

impl SwapBeat {
    /// `None` without the checks of this server.
    pub(crate) fn new(app: &Arc<App>) -> Option<Self> {
        let brakes = app.services.find::<checks_api::Brakes>()?;
        let host = app.services.find::<ReviewHost>()?;
        let runtime = tokio::runtime::Handle::current();
        let kill = Box::new(move |pid| drop(runtime.spawn(host.kill_tree_and_group(pid))));
        let weak = Arc::downgrade(app);
        let note = Box::new(move |task_id: &str, text: &str| {
            let board = weak.upgrade().and_then(|app| app.services.find::<Board>()).ok_or("no board")?;
            let note = topics_server_tasks::AddCommentArgs {
                task_id: task_id.into(),
                author: "system".into(),
                kind: Some("service".into()),
                content: text.into(),
                ..Default::default()
            };
            on_board(board, move |svc| svc.add_comment(&note).map(drop))
        });
        let deps = checks_api::SwapBrakeDeps { kill, note, now: Box::new(topics_server_core::js::now_ms) };
        Some(Self { app: app.clone(), brake: checks_api::SwapBrake::new(brakes, deps) })
    }

    /// One beat. `last_freeze_at`: the freezer acted then, and the brake waits
    /// for it to show. Blocks on a write: not for async threads.
    pub(crate) fn tick(&mut self, last_freeze_at: Option<i64>) -> checks_api::SwapBrakeOutcome {
        let (Some(signal), Some(host)) = (self.app.services.find::<MemSignal>(), self.app.services.find::<ReviewHost>()) else {
            return Default::default();
        };
        self.brake.tick(&review_verdict(&signal.swap()), &host.freezable_runs(), last_freeze_at)
    }
}

/// A memory window that reads as sustained swap, for as long as the test runs. Its
/// clock stands still at the newest sample: a sample is good for thirty seconds and
/// no beat takes new ones here, so on a loaded machine the window went stale before
/// the first beat had read it.
#[cfg(test)]
pub(crate) fn stage_sustained_swap(app: &App) {
    let now = topics_server_core::js::now_ms();
    let samples: Vec<serde_json::Value> = (0..=10)
        .map(|i| {
            let at = now - (10 - i) * 10_000;
            serde_json::json!({ "at": at, "availGB": 1.0, "swapins": i * 3_000, "compressorPages": 1_000, "pageSize": 16_384, "swapUsedMB": 4_000, "swapTotalMB": 8_000 })
        })
        .collect();
    let file = app.ctx.data_dir.join("staged-mem-samples.json");
    std::fs::write(&file, serde_json::json!({ "v": 1, "samples": samples }).to_string()).unwrap();
    let store = topics_server_fleet::nodes::mem_signal::FileMemSampleStore(file);
    app.services.swap(Arc::new(MemSignal::new(true, Some(Arc::new(store)), Some(Arc::new(move || now as f64)))));
}
