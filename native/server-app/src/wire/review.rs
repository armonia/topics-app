//! `native/server-review` in the server without Bun.
//!
//! One [`ReviewHost`] implements every port of `server-review`. A method either
//! calls the public service of the crate that owns it, or answers
//! `not wired: <crate>::<function>`. Where the signature has no error, the
//! comment on the method says which answer it gives and why that one cannot
//! destroy work or read as a success.
//!
//! Cards are read and written through [`Board`] (`TaskService` on the one
//! writer), the landing columns through `server-landing` (`landing::records`).
//!
//! In the registry: [`ReviewHost`], [`ChecksGate`], `Brakes`, `ReviewSweep`,
//! `CiPhase`, `PrWaits`, [`Previews`], [`ChatWiring`] and [`PreviewTexts`]. The
//! land finds them there; the sweep that drives the CI phase is the land's own.
//!
//! No route: every route that reaches this crate is in the router of
//! `server-tasks-api` (card land, preview, checks) or `server-chat-api`
//! (`/api/topics/previews`, `/api/topics/:id/preview`).

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
use std::time::Duration;

use axum::Router;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_core::{Ctx, Db};
use topics_server_landing::history::{landing_files::landing_files, Git};
use topics_server_landing::ports::{self as landing, Runner as _};
use topics_server_landing::records::{path::find_stalled_cards, sheet};
use topics_server_fleet::api::commands::Commands;
use topics_server_fleet::nodes::mem_signal::MemSignal;
use topics_server_review::api::checks as checks_api;
use topics_server_review::api::ci as ci_api;
use topics_server_review::api::ci::{commit_ci_green, Spawn, Spawned, CALL_TIMEOUT_MS};
use topics_server_review::api::evidence as evidence_api;
use topics_server_review::api::preview as preview_api;
use topics_server_review::ports::checks as cp;
use topics_server_review::ports::ci;
use topics_server_review::ports::evidence as ev;
use topics_server_review::ports::preview as pv;
use topics_server_system_around::processes::swap_freeze::SwapFreezer;
use topics_server_system_around::integrations::retry_ceiling::{self, RetryColumns, RetryRecord};
use topics_server_shared::server::{low_priority, quiet_mode::quiet_skip};
use topics_server_shared::services::{image_shape, red_bounce, rework_notes};
use topics_server_shared::shared::{ask_class, error_text, gate_slowdown, media_kind, person_copy, test_time_slack};
use topics_server_tasks::ports::Clock;
use topics_server_tasks::pure::{board_contract, board_questions, comment_author};
use topics_server_tasks::side::misc::dedupe;
use topics_server_tasks::{AddCommentArgs, CreateTaskInput, ReviewDecisionArgs, Task, TaskError, TaskService, UpdateArgs};

use super::landing::{records, BoundedRunner, LandingDesk};
use super::tasks::Board;
use crate::App;

pub(crate) type Previews = preview_api::PreviewManager<ReviewHost>;
pub(crate) type ChatWiring = preview_api::ChatPreviewWiring<ReviewHost, ReviewHost>;
pub(crate) type PreviewTexts = evidence_api::TopicPreviews<ReviewHost>;
pub(crate) type ChecksGate = checks_api::ChecksGate;

const KILL_GRACE: Duration = Duration::from_secs(5);
/// `STALE_STREAM_CHECK_INTERVAL_MS`.
const LIGHTS_EVERY: Duration = Duration::from_secs(30);
/// `DISPATCH_POLL_MS`.
const BRAKE_EVERY: Duration = Duration::from_secs(10);
const ORPHAN_SWEEP_DELAY: Duration = Duration::from_secs(10);
/// `MACHINE_ROW_SQL` of `shared/board-questions.ts`, a fixed SQL fragment.
const MACHINE_ROW_SQL: &str = "typeof(blocks) = 'text' AND (blocks LIKE '%\"kind\":\"goal-nudge\"%' OR blocks LIKE '%\"kind\":\"command-wake\"%')";
const REMEASURE_COLUMNS: RetryColumns =
    RetryColumns { commit: checks_api::REMEASURE_COLUMNS[0], tries: checks_api::REMEASURE_COLUMNS[1], at: checks_api::REMEASURE_COLUMNS[2] };
const RERUN_COLUMNS: RetryColumns = RetryColumns { commit: "ci_rerun_commit", tries: "ci_rerun_tries", at: "ci_rerun_at" };

fn not_wired(what: &str) -> String {
    format!("not wired: {what}")
}

fn refuse<T>(what: &str) -> Result<T, String> {
    Err(not_wired(what))
}

fn host_refuse<T>(what: &str) -> pv::HostResult<T> {
    Err(pv::HostError(not_wired(what)))
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

/// The pids the Processes panel claims. Found in the registry, else read from
/// `server-fleet::api::commands::Commands`.
#[derive(Clone)]
pub(crate) struct ClaimedPids(pub Arc<dyn Fn() -> Vec<u32> + Send + Sync>);

fn claimed_pids(services: &crate::Registry) -> Option<ClaimedPids> {
    if let Some(given) = services.find::<ClaimedPids>() {
        return Some(given.as_ref().clone());
    }
    let commands = services.find::<Commands>()?;
    Some(ClaimedPids(Arc::new(move || commands.list_running_script_pids())))
}

/// One write on the board's writer, for a synchronous port on any thread of the
/// runtime. Refused while this thread holds that writer: it would wait forever.
pub(super) fn on_board<T: Send + 'static>(
    board: Arc<Board>,
    change: impl FnOnce(&TaskService) -> topics_server_tasks::Result<T> + Send + 'static,
) -> Result<T, String> {
    if Board::writing() {
        return Err("the board's writer is already held by this thread".into());
    }
    let runtime = tokio::runtime::Handle::try_current().map_err(|e| e.to_string())?;
    std::thread::scope(|scope| {
        scope
            .spawn(move || {
                let _inside = runtime.enter();
                board.write(change).map_err(|e| e.to_string())
            })
            .join()
            .map_err(|_| "the write stopped".to_string())?
    })
}

/// The `task:updated` frame of a card.
pub(super) fn updated_frame(task: &Task) -> Value {
    json!({ "type": "task:updated", "projectId": task.project_id, "task": task })
}

/// A shape of one module as the shape of another: same field names in JSON.
macro_rules! reshape {
    ($value:expr) => {
        serde_json::to_value($value).and_then(serde_json::from_value).map_err(|e| e.to_string())
    };
}

/// Every port of `server-review`. Cheap to clone.
#[derive(Clone)]
pub(crate) struct ReviewHost(Arc<Inner>);

struct Inner {
    /// Weak: the services holding this host live in the registry of the app.
    app: Weak<App>,
    ctx: Ctx,
    root: PathBuf,
    runs: Mutex<Vec<Arc<cp::FreezableRun>>>,
    stale_checks: checks_api::StaleChecksNoter,
    peaks: OnceLock<topics_server_prompt::memory_gate::CardPeaks<checks::PeakPorts>>,
}

impl ReviewHost {
    fn new(app: &Arc<App>) -> Self {
        Self(Arc::new(Inner { app: Arc::downgrade(app), ctx: app.ctx.clone(), root: app.root.clone(), runs: Mutex::default(), stale_checks: Default::default(), peaks: OnceLock::new() }))
    }

    fn find<T: std::any::Any + Send + Sync>(&self) -> Option<Arc<T>> {
        self.0.app.upgrade().and_then(|app| app.services.find::<T>())
    }

    fn claimed(&self) -> Option<ClaimedPids> {
        self.0.app.upgrade().and_then(|app| claimed_pids(&app.services))
    }

    fn db(&self) -> &Db {
        &self.0.ctx.db
    }

    fn board(&self) -> Result<Arc<Board>, String> {
        self.find::<Board>().ok_or_else(|| not_wired("server-tasks::TaskService (no board)"))
    }

    /// One write of the board, from a synchronous port.
    fn change<T: Send + 'static>(&self, change: impl FnOnce(&TaskService) -> topics_server_tasks::Result<T> + Send + 'static) -> Result<T, String> {
        on_board(self.board()?, change)
    }

    /// One write of the board, from an async port.
    async fn write_card<T: Send + 'static>(&self, change: impl FnOnce(&TaskService) -> topics_server_tasks::Result<T> + Send + 'static) -> Result<T, String> {
        let board = self.board()?;
        tokio::task::spawn_blocking(move || board.write(change).map_err(|e| e.to_string())).await.map_err(|e| e.to_string())?
    }

    /// A function of `server-landing` on a card, from an async port.
    async fn landing<T: Send + 'static>(&self, ask: impl FnOnce(&Arc<Board>) -> Result<T, String> + Send + 'static) -> Result<T, String> {
        let board = self.board()?;
        tokio::task::spawn_blocking(move || ask(&board)).await.map_err(|e| e.to_string())?
    }

    async fn read_card<T: Send + 'static>(&self, ask: impl FnOnce(&TaskService) -> topics_server_tasks::Result<T> + Send + 'static) -> Result<T, String> {
        let board = self.board()?;
        tokio::task::spawn_blocking(move || board.read(ask).map_err(|e| e.to_string())).await.map_err(|e| e.to_string())?
    }

    /// A raw write on a card from a port that may run inside a write of the
    /// board: then it lands after it.
    fn sql_on_card(&self, what: &'static str, change: impl FnOnce(&Connection) -> rusqlite::Result<()> + Send + 'static) -> Result<(), String> {
        let board = self.board()?;
        if Board::writing() {
            board.later(what, move |db| {
                if let Err(error) = change(db) {
                    eprintln!("[review] {what}: {error}");
                }
            });
            return Ok(());
        }
        on_board(board, move |svc| change(svc.db).map_err(TaskError::from))
    }

    /// Sends the card as it is now to the boards that have it open.
    fn tell(&self, task_id: &str) {
        let Ok(board) = self.board() else { return eprintln!("[review] announce {task_id}: {}", not_wired("server-tasks::TaskService::get")) };
        match board.read(|svc| svc.get(task_id, None)) {
            Ok(Some(found)) => self.0.ctx.events.publish(updated_frame(&found.task)),
            Ok(None) => {}
            Err(error) => eprintln!("[review] announce {task_id}: {error}"),
        }
    }

    /// Asks the landing desk on a blocking thread: its answers run git and `gh`.
    async fn desk<T: Send + 'static>(&self, ask: impl FnOnce(&LandingDesk) -> T + Send + 'static) -> Result<T, String> {
        let desk = self.find::<LandingDesk>().ok_or_else(|| not_wired("server-landing::LandingDesk"))?;
        tokio::task::spawn_blocking(move || ask(&desk)).await.map_err(|e| e.to_string())
    }

    async fn read<T: Send + 'static>(&self, query: impl FnOnce(&Connection) -> rusqlite::Result<T> + Send + 'static) -> Result<T, String> {
        self.db().read(query).await.map_err(|e| e.to_string())
    }

    fn read_now<T>(&self, query: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, String> {
        self.db().read_blocking(query).map_err(|e| e.to_string())
    }

    /// For the ports that write from a synchronous method: the write runs on
    /// another thread, so it works on any kind of tokio runtime.
    fn write_now<T: Send + 'static>(&self, change: impl FnOnce(&Connection) -> rusqlite::Result<T> + Send + 'static) -> Result<T, String> {
        let runtime = tokio::runtime::Handle::try_current().map_err(|e| e.to_string())?;
        let db = self.db().clone();
        std::thread::scope(|scope| {
            scope.spawn(move || runtime.block_on(db.write(change))).join().map_err(|_| "the write stopped".to_string())?.map_err(|e| e.to_string())
        })
    }

    /// One optional text column of one card.
    async fn card_text(&self, task_id: &str, column: &'static str) -> Result<Option<String>, String> {
        let id = task_id.to_string();
        self.read(move |db| {
            let row: Option<Option<String>> = db.query_row(&format!("SELECT {column} FROM tasks WHERE id = ?1"), [id], |r| r.get(0)).optional()?;
            Ok(row.flatten())
        })
        .await
    }
}

/// The name this machine registers itself with; `None` when it cannot be told.
pub(super) fn hostname() -> Option<String> {
    let out = Command::new("hostname").output().ok().filter(|o| o.status.success())?;
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string()).filter(|h| !h.is_empty())
}

fn worktree_row(db: &Connection, id: &str) -> rusqlite::Result<Option<preview_api::PreviewWorktree>> {
    db.query_row("SELECT id, abs_path, branch_name, project_id, mode FROM worktrees WHERE id = ?1", [id], |r| {
        Ok(preview_api::PreviewWorktree { id: r.get(0)?, abs_path: r.get(1)?, branch_name: r.get(2)?, project_id: r.get(3)?, mode: r.get(4)? })
    })
    .optional()
}

fn topic_worktree(db: &Connection, topic_id: &str) -> rusqlite::Result<Option<preview_api::PreviewWorktree>> {
    let id: Option<Option<String>> = db.query_row("SELECT worktree_id FROM topics WHERE id = ?1", [topic_id], |r| r.get(0)).optional()?;
    match id.flatten().filter(|id| !id.is_empty()) {
        Some(id) => worktree_row(db, &id),
        None => Ok(None),
    }
}

/// `createWorktreeOfTask` of `server/services/task-worktree.ts`: the chat of the
/// card first; then, only for a card that runs here, its last attempt.
pub(super) fn card_worktree(db: &Connection, task_id: &str, host: Option<&str>) -> rusqlite::Result<Option<preview_api::PreviewWorktree>> {
    let task: Option<(Option<String>, Option<String>)> =
        db.query_row("SELECT assigned_topic_id, machine_id FROM tasks WHERE id = ?1", [task_id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    let (topic, machine) = task.unwrap_or_default();
    if let Some(topic) = topic.filter(|t| !t.is_empty()) {
        let linked: Option<Option<String>> = db.query_row("SELECT worktree_id FROM topics WHERE id = ?1", [&topic], |r| r.get(0)).optional()?;
        if let Some(id) = linked.flatten().filter(|id| !id.is_empty()) {
            return worktree_row(db, &id);
        }
    }
    if let Some(machine) = machine.filter(|m| !m.is_empty()) {
        let local: Option<String> = match host {
            Some(host) => db.query_row("SELECT id FROM machines WHERE hostname = ?1", [host], |r| r.get(0)).optional()?,
            None => None,
        };
        if local.as_deref() != Some(machine.as_str()) {
            return Ok(None);
        }
    }
    let attempt: Option<String> = db
        .query_row("SELECT worktree_id FROM task_attempts WHERE task_id = ?1 AND worktree_id IS NOT NULL ORDER BY idx DESC LIMIT 1", [task_id], |r| r.get(0))
        .optional()
        .unwrap_or(None);
    match attempt {
        Some(id) => worktree_row(db, &id),
        None => Ok(None),
    }
}
/// What `#[async_trait]` generates, written by hand: this crate does not depend
/// on `async-trait`.
macro_rules! asynk {
    (fn $name:ident<$($lt:lifetime),*>(&$s:lifetime $me:ident $(, $arg:ident: $ty:ty)*) -> $out:ty $body:block) => {
        fn $name<$s, $($lt,)* 'future>(&$s $me $(, $arg: $ty)*) -> Pin<Box<dyn Future<Output = $out> + Send + 'future>>
        where
            $s: 'future,
            $($lt: 'future,)*
            Self: 'future,
        {
            Box::pin(async move $body)
        }
    };
}

mod board;
mod chats;
mod checks;
mod evidence;
mod integration;
mod lands;
mod preview;
mod rounds;

use lands::{RunnerSpawn, STALL_MINUTES};
#[cfg(test)]
mod tests;

// ---- wiring ----

fn media_dir(ctx: &Ctx) -> PathBuf {
    ctx.data_dir.join("media").join("task-previews")
}

/// `TOPICS_CHECKS_LANES`, else two on a machine with 12 cores or more.
fn checks_lanes(forced: Option<&str>, cores: usize) -> usize {
    match forced.and_then(|v| v.trim().parse::<f64>().ok()).filter(|n| n.is_finite() && *n >= 1.0) {
        Some(n) => n as usize,
        None if cores >= 12 => 2,
        None => 1,
    }
}

/// `TOPICS_MAX_CHAT_PREVIEWS`, default 2.
fn chat_preview_cap(forced: Option<&str>) -> usize {
    forced.and_then(|v| v.trim().parse::<f64>().ok()).filter(|n| n.is_finite() && *n >= 1.0).map_or(2, |n| n as usize)
}

/// `noteExternalWaitChanged`: the chat's waits are read again. No frame leaves for the clients.
fn external_wait_changed(app: &Arc<App>) -> Arc<dyn Fn(&str) + Send + Sync> {
    let app = Arc::downgrade(app);
    Arc::new(move |wait| {
        let Some(app) = app.upgrade() else { return };
        match app.services.find::<super::hub::CardFramesPort>() {
            // The kind of frame that makes that reader look at every wait again.
            Some(port) => port.0.note_external_wait_frame(&json!({ "type": "mail-wait:changed", "waitId": wait })),
            None => eprintln!("[review] pull request wait {wait} changed: {}", not_wired("server-attention::external_waits (no CardFramesPort)")),
        }
    })
}

/// `createCiPhase`: its timers are the ones of the land's sweep.
fn ci_phase(app: &Arc<App>, host: &ReviewHost) -> ci_api::CiPhase {
    let shared = Arc::new(host.clone());
    let events = app.ctx.events.clone();
    ci_api::CiPhase::new(ci_api::CiPhaseDeps {
        db: app.ctx.db.clone(),
        board: shared.clone(),
        rounds: shared.clone(),
        claims: shared.clone(),
        path: shared.clone(),
        lands: shared.clone(),
        integration: shared.clone(),
        contract: shared.clone(),
        models: shared.clone(),
        main_ci: shared.clone(),
        pictures: Some(Arc::new(ci_api::CardPictures {
            board: shared.clone(),
            pictures: shared,
            spawn: host.spawner(),
            media: topics_server_core::dirs::topics_home().join("media"),
        })),
        publish: Arc::new(move |frame| events.publish(frame)),
        queue: Arc::new(ci_api::create_integration_queue),
        collect_ms: None,
    })
}

pub fn install(app: &Arc<App>) {
    let host = ReviewHost::new(app);
    app.services.put(Arc::new(host.clone()));
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
    let lanes = checks_lanes(std::env::var("TOPICS_CHECKS_LANES").ok().as_deref(), cores);
    app.services.put(Arc::new(ChecksGate::new(Arc::new(host.clone()), lanes)));
    app.services.put(checks_api::Brakes::new(Arc::new(host.clone())));
    app.services.put(Arc::new(checks_api::ReviewSweep::new(Arc::new(host.clone()), lanes)));
    app.services.put(Arc::new(ci_phase(app, &host)));
    let reader = ci_api::GhPrReader { spawn: host.spawner(), cwd: app.root.to_string_lossy().into_owned() };
    let changed = external_wait_changed(app);
    app.services.put(Arc::new(ci_api::PrWaits::new(app.ctx.db.clone(), Arc::new(reader), Arc::new(host.clone()), changed)));

    let previews = preview_api::PreviewManager::new(
        host.clone(),
        preview_api::PreviewConfig {
            media_dir: media_dir(&app.ctx).to_string_lossy().into_owned(),
            max_chat_previews: Some(chat_preview_cap(std::env::var("TOPICS_MAX_CHAT_PREVIEWS").ok().as_deref())),
            ..Default::default()
        },
    );
    let chats = ChatWiring::new(host.clone());
    chats.set_manager(previews.clone());
    app.services.put(Arc::new(previews));
    app.services.put(Arc::new(chats));

    // The chat previews of the sidebar read the database on their own connection.
    let main_file = app.ctx.db.read_blocking(|db| db.query_row("SELECT file FROM pragma_database_list WHERE name = 'main'", [], |r| r.get::<_, String>(0)));
    match main_file {
        Ok(path) if !path.is_empty() => app.services.put(Arc::new(PreviewTexts::new(PathBuf::from(path), host))),
        _ => eprintln!("[review] chat preview texts not installed: no database file"),
    }
}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

pub fn start(app: &Arc<App>) {
    let env = topics_server_shared::api::process_env();
    clear_dead_lights(app);
    arm_orphan_sweep(app, ORPHAN_SWEEP_DELAY);
    arm_lights_sweep(app);
    arm_swap_brake(app);
    if !quiet_skip("pull request waits", &env) {
        app.services.get::<ci_api::PrWaits>().start();
    }
}

/// One pass on the `running` lights the gate no longer has: `sweepStaleChecksLights`.
fn sweep_lights(app: &App) -> Vec<String> {
    let (Some(host), Some(gate)) = (app.services.find::<ReviewHost>(), app.services.find::<ChecksGate>()) else { return Vec::new() };
    checks_api::sweep_stale_checks_lights(&*host, Some(&|id: &str| gate.is_running(id)))
}

/// Bun does it at the end of every pass on the stale streams, on the same beat.
fn arm_lights_sweep(app: &Arc<App>) {
    let app = Arc::downgrade(app);
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(LIGHTS_EVERY).await;
            let Some(app) = app.upgrade() else { return };
            if let Err(error) = tokio::task::spawn_blocking(move || sweep_lights(&app)).await {
                eprintln!("[checks] sweep of the 'running' lights stopped: {error}");
            }
        }
    });
}

/// `createSwapBrake` on its beat. The memory is sampled by `capacity`; the
/// freezer of `server-system-around` shares one window with this brake.
fn arm_swap_brake(app: &Arc<App>) {
    let (Some(host), Some(brakes)) = (app.services.find::<ReviewHost>(), app.services.find::<checks_api::Brakes>()) else { return };
    let Some(signal) = app.services.find::<MemSignal>() else {
        return eprintln!("[review] swap brake not armed: {}", not_wired("server-fleet::nodes::mem_signal::MemSignal"));
    };
    let runtime = tokio::runtime::Handle::current();
    let noted = host.clone();
    let mut brake = checks_api::SwapBrake::new(
        brakes,
        checks_api::SwapBrakeDeps {
            kill: Box::new(move |pid| drop(runtime.spawn(topics_server_fleet::processes::tree::kill_process_tree(pid, KILL_GRACE, true)))),
            note: Box::new(move |task, text| cp::BounceDesk::add_service_comment(&*noted, task, text)),
            now: Box::new(topics_server_core::js::now_ms),
        },
    );
    let app = Arc::downgrade(app);
    tokio::spawn(async move {
        let mut beat = tokio::time::interval(BRAKE_EVERY);
        beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        beat.tick().await;
        loop {
            beat.tick().await;
            let Some(app) = app.upgrade() else { return };
            let foreign = app.services.find::<Mutex<SwapFreezer>>().and_then(|f| lock(&f).last_action_at());
            let (verdict, runs) = (signal.swap(), cp::RunRegistry::freezable_runs(&*host));
            let verdict = cp::SwapVerdict {
                sustained: verdict.sustained,
                pages_read_back_per_s: verdict.pages_read_back_per_s,
                debt_gb_per_min: verdict.debt_gb_per_min,
                swap_pct: verdict.swap_pct,
                covered_ms: verdict.covered_ms,
            };
            // The note on the card is a write: not on this thread.
            match tokio::task::spawn_blocking(move || {
                brake.tick(&verdict, &runs, foreign);
                brake
            })
            .await
            {
                Ok(back) => brake = back,
                Err(error) => return eprintln!("[checks-swap] the brake stopped: {error}"),
            }
        }
    });
}

/// Bun's boot pass of `routes/tasks-checks-delivery.ts`: no run is alive yet, so
/// every `running` light is a dead process's. Done before anything can start one.
fn clear_dead_lights(app: &Arc<App>) {
    let Some(board) = app.services.find::<Board>() else { return };
    match on_board(board, |svc| svc.clear_stale_checks_runs(&|_| false)) {
        Ok(off) if !off.is_empty() => println!("[checks] {} 'running' lights of a dead process switched off", off.len()),
        Ok(_) => {}
        Err(error) => eprintln!("[checks] boot pass on the 'running' lights failed: {error}"),
    }
}

/// The boot sweep of the preview servers a dead server left behind. `None`: not armed.
fn arm_orphan_sweep(app: &Arc<App>, after: Duration) -> Option<tokio::task::JoinHandle<Vec<u16>>> {
    if claimed_pids(&app.services).is_none() {
        eprintln!("[review] preview orphan sweep not armed: not wired: server-fleet::api::commands::Commands, a claimed server could not be told from an orphan");
        return None;
    }
    let previews = app.services.find::<Previews>()?;
    Some(tokio::spawn(async move {
        tokio::time::sleep(after).await;
        let ports = previews.sweep_orphans().await;
        if !ports.is_empty() {
            let ports: Vec<String> = ports.iter().map(u16::to_string).collect();
            println!("[preview] boot sweep: freed the ports {}", ports.join(", "));
        }
        ports
    }))
}
