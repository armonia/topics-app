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
//! In the registry: [`ReviewHost`], [`ChecksGate`], [`Previews`], [`ChatWiring`]
//! and [`PreviewTexts`]. Not there on purpose: `PrWaits` (no chat can be woken,
//! so a wait would be accepted and never answered), `CiPhase` (no land and no
//! dispatcher: a card entered in it would never leave) and `ReviewSweep` (no
//! door to the delivery routes of `server-tasks-api`).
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
use std::sync::{Arc, Mutex, MutexGuard, Weak};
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
use topics_server_review::api::checks as checks_api;
use topics_server_review::api::ci::{commit_ci_green, Spawn, Spawned, CALL_TIMEOUT_MS};
use topics_server_review::api::evidence as evidence_api;
use topics_server_review::api::preview as preview_api;
use topics_server_review::ports::checks as cp;
use topics_server_review::ports::ci;
use topics_server_review::ports::evidence as ev;
use topics_server_review::ports::preview as pv;
use topics_server_system_around::integrations::retry_ceiling::{self, RetryColumns, RetryRecord};
use topics_server_shared::server::low_priority;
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
}

impl ReviewHost {
    fn new(app: &Arc<App>) -> Self {
        Self(Arc::new(Inner { app: Arc::downgrade(app), ctx: app.ctx.clone(), root: app.root.clone(), runs: Mutex::default(), stale_checks: Default::default() }))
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

// ---- ports::checks ----

impl cp::CheckWords for ReviewHost {
    fn max_checks(&self) -> usize {
        board_contract::MAX_CHECKS
    }
    fn not_measured_exit(&self) -> i64 {
        i64::from(board_contract::NOT_MEASURED_EXIT)
    }
    fn is_ci_evidence(&self, cmd: &str) -> bool {
        board_contract::is_ci_evidence_check(cmd)
    }
    fn gates_ci_cmd(&self) -> String {
        board_contract::GATES_CI_CHECK.1.to_string()
    }
    fn unit_ci_cmd(&self) -> String {
        board_contract::UNIT_CI_CHECK.1.to_string()
    }
    /// `GATES_STEPS` is nowhere in Rust: empty, so no command is taken for a gate step and dropped.
    fn gates_steps(&self) -> Vec<String> {
        Vec::new()
    }
    fn delivery_stopped_note(&self) -> String {
        rework_notes::DELIVERY_STOPPED_NOTE.to_string()
    }
    fn checks_summary_green(&self, skipped: &[(String, String)]) -> String {
        let skipped: Vec<_> = skipped
            .iter()
            .map(|(name, why)| if why.is_empty() { person_copy::Skipped::Name(name) } else { person_copy::Skipped::Why { name, why } })
            .collect();
        person_copy::checks_summary_green(&skipped)
    }
    fn stale_checks_note(&self, measured: bool) -> String {
        person_copy::stale_checks_note(measured)
    }
}

/// Kept here: the governor that freezes runs (`server-metering`) has no door for them yet.
impl cp::RunRegistry for ReviewHost {
    fn register_run(&self, run: Arc<cp::FreezableRun>) {
        let mut runs = lock(&self.0.runs);
        match runs.iter_mut().find(|r| r.id == run.id) {
            Some(old) => *old = run,
            None => runs.push(run),
        }
    }
    fn unregister_run(&self, id: &str) {
        lock(&self.0.runs).retain(|r| r.id != id);
    }
    fn freezable_runs(&self) -> Vec<Arc<cp::FreezableRun>> {
        lock(&self.0.runs).clone()
    }
}

impl cp::Processes for ReviewHost {
    fn kill_tree_and_group(&self, pid: u32) -> cp::BoxFuture<()> {
        Box::pin(topics_server_fleet::processes::tree::kill_process_tree(pid, KILL_GRACE, true))
    }
    fn low_priority_argv(&self, argv: Vec<String>) -> Vec<String> {
        low_priority::low_priority_argv(&argv, low_priority::platform(), low_priority::knobs())
    }
    fn pinned_bun_path(&self, cwd: &Path, base_path: Option<&str>) -> (Option<String>, Option<String>) {
        let pinned = topics_server_system_around::processes::probes::pinned_bun_path(&cwd.to_string_lossy(), base_path, &self.0.root.to_string_lossy());
        (pinned.path, pinned.note)
    }
    /// `slotCount` is nowhere in Rust: one slot, the choice that loads the machine least.
    fn gate_slots(&self) -> i64 {
        1
    }
    fn process_state(&self, pid: i64) -> Option<String> {
        let pid = u32::try_from(pid).ok()?;
        let out = Command::new("ps").args(["-o", "pid=,state=", "-p", &pid.to_string()]).output().ok()?;
        topics_server_fleet::processes::liveness::parse_states(&String::from_utf8_lossy(&out.stdout)).remove(&pid)
    }
    /// Not wired: `server-prompt::memory_gate::CardPeaks` needs ports no wiring builds. `None`: unknown.
    fn tree_footprint_kb(&self, _pid: u32) -> cp::BoxFuture<Option<f64>> {
        Box::pin(async { None })
    }
    /// Not wired: `server-prompt::memory_gate::CardPeaks::record_live_tree`.
    fn record_card_live_tree(&self, _task_id: &str, _mb: Option<f64>) {}
    /// Not wired: `server-prompt::memory_gate::CardPeaks::record`.
    fn record_card_mem_peak(&self, _task_id: &str, _gb: f64) {}
}

/// Byte offset of a UTF-16 offset, as `server-capacity` counts.
fn byte_at(text: &str, units: usize) -> usize {
    let mut seen = 0;
    for (at, c) in text.char_indices() {
        if seen >= units {
            return at;
        }
        seen += c.len_utf16();
    }
    text.len()
}

impl cp::SlotLines for ReviewHost {
    fn parse_slot_acquired(&self, text: &str) -> Option<i64> {
        topics_server_capacity::queues::slot_acquired::parse_slot_acquired(text).map(|ms| ms as i64)
    }
    fn parse_slot_run(&self, text: &str) -> Option<(String, usize)> {
        topics_server_capacity::queues::slot_acquired::parse_slot_run(text).map(|r| (r.run, byte_at(text, r.end)))
    }
    fn has_slot_waiting(&self, text: &str) -> bool {
        topics_server_capacity::queues::slot_acquired::has_slot_waiting(text)
    }
    fn find_slot_queued_again(&self, text: &str, run: &str) -> Option<(usize, i64, i64)> {
        topics_server_capacity::queues::slot_acquired::find_slot_queued_again(text, run).map(|q| (byte_at(text, q.end), q.pid as i64, q.group as i64))
    }
    fn find_slot_reacquired(&self, text: &str, run: &str) -> Option<usize> {
        topics_server_capacity::queues::slot_acquired::find_slot_reacquired(text, run).map(|end| byte_at(text, end))
    }
    fn parse_gate_slowdown(&self, text: &str) -> Option<f64> {
        gate_slowdown::parse_gate_slowdown(text)
    }
    fn time_slack(&self, load: f64, cores: usize, forced: Option<&str>) -> f64 {
        test_time_slack::time_slack(load, cores as f64, forced)
    }
    fn time_slack_note(&self, slack: f64, load: f64, cores: usize) -> String {
        test_time_slack::time_slack_note(slack, load, cores as f64)
    }
}

/// The remote queue needs `server-system-around::integrations::remote_check::run_with_fallback`
/// behind an adapter nobody wrote: every check runs here, under the local memory gates.
impl cp::RemoteChecks for ReviewHost {
    fn runs_remotely(&self, _cmd: &str) -> bool {
        false
    }
    fn with_remote_fallback(&self, inner: cp::Exec) -> cp::Exec {
        inner
    }
}

fn fleet_verdict(v: &cp::SwapVerdict) -> topics_server_fleet::nodes::mem_signal::SwapVerdict {
    topics_server_fleet::nodes::mem_signal::SwapVerdict {
        sustained: v.sustained,
        pages_read_back_per_s: v.pages_read_back_per_s,
        debt_gb_per_min: v.debt_gb_per_min,
        swap_pct: v.swap_pct,
        covered_ms: v.covered_ms,
    }
}

impl cp::SwapWords for ReviewHost {
    fn swap_signs(&self, verdict: &cp::SwapVerdict) -> String {
        topics_server_fleet::nodes::mem_signal::swap_signs(&fleet_verdict(verdict))
    }
    fn swap_reason(&self, verdict: &cp::SwapVerdict) -> String {
        topics_server_fleet::nodes::mem_signal::swap_reason_it(&fleet_verdict(verdict))
    }
}

impl cp::ServerLog for ReviewHost {
    fn log(&self, level: cp::LogLevel, line: &str) {
        match level {
            cp::LogLevel::Log => println!("{line}"),
            cp::LogLevel::Warn | cp::LogLevel::Error => eprintln!("{line}"),
        }
    }
}

impl cp::ChecksLights for ReviewHost {
    fn clear_stale(&self, is_live: &dyn Fn(&str) -> bool) -> Result<Vec<String>, String> {
        let running = self.read_now(|db| {
            db.prepare("SELECT id FROM tasks WHERE checks_state = 'running'")?.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()
        })?;
        // `is_live` cannot travel to the writer: only what it rejected here may
        // be switched off there, so a run that starts in between stays lit.
        let dead: Vec<String> = running.into_iter().filter(|id| !is_live(id)).collect();
        if dead.is_empty() {
            return Ok(dead);
        }
        self.change(move |svc| svc.clear_stale_checks_runs(&move |id| !dead.iter().any(|d| d == id)))
    }
    fn announce(&self, task_id: &str) {
        self.tell(task_id);
    }
    fn resume(&self, task_id: &str) {
        eprintln!("[review] resume {task_id}: {}", not_wired("server-tasks-api::settleDelivery"));
    }
    fn warn(&self, line: &str) {
        eprintln!("{line}");
    }
}

impl cp::BounceDesk for ReviewHost {
    fn recorded_actor(&self, actor: &str, by: Option<&str>) -> String {
        comment_author::recorded_actor(actor, by).to_string()
    }
    fn reviewer_covers(&self, project_id: &str) -> Result<Vec<String>, String> {
        self.read_now(|db| Ok(topics_server_tasks::side::cards::workflow::read_workflow_rules(db, project_id).map(|r| r.reviewer_covers)))?
            .map_err(|e| e.to_string())
    }
    /// The first owner of the app settings, else a word that names nobody.
    fn owner_name(&self) -> String {
        let settings = self.read_now(topics_server_prefs::settings::app_settings).unwrap_or(Value::Null);
        let raw = &settings["settings"]["ownerNames"];
        let list = match raw {
            Value::String(text) => serde_json::from_str(text).unwrap_or(Value::Null),
            other => other.clone(),
        };
        list.as_array()
            .and_then(|names| names.iter().filter_map(Value::as_str).map(str::trim).find(|n| !n.is_empty()))
            .unwrap_or("owner")
            .to_string()
    }
    fn add_service_comment(&self, task_id: &str, content: &str) -> Result<(), String> {
        let args = AddCommentArgs { task_id: task_id.into(), author: "system".into(), content: content.into(), kind: Some("service".into()), ..Default::default() };
        self.change(move |svc| svc.add_comment(&args).map(drop))
    }
    fn clear_land_intent(&self, task_id: &str) -> Result<(), String> {
        records::set_land_intent(&self.board()?, task_id, None, false).map(drop)
    }
}

fn sweep_task(db: &Connection, id: &str) -> rusqlite::Result<Option<cp::SweepTask>> {
    db.query_row(
        "SELECT id, project_id, delivery_commit, delivery_branch, human_ask, checks_state, checks_commit, created_at, land_intent FROM tasks WHERE id = ?1",
        [id],
        |r| {
            Ok(cp::SweepTask {
                id: r.get(0)?,
                project_id: r.get(1)?,
                delivery_commit: r.get(2)?,
                delivery_branch: r.get(3)?,
                human_ask: r.get(4)?,
                checks_state: r.get(5)?,
                checks_commit: r.get(6)?,
                created_at: r.get(7)?,
                land_intent: r.get(8)?,
            })
        },
    )
    .optional()
}

impl cp::ReviewDesk for ReviewHost {
    fn run_checks_gate(&self, _task_id: &str, _project_id: &str, _leg_ms: i64, _first: bool) -> cp::BoxFuture<Result<topics_server_review::api::checks::ChecksLeg, String>> {
        Box::pin(async { refuse("server-tasks-api::runChecksGate") })
    }
    fn capture_delivery(&self, _task_id: &str) -> cp::BoxFuture<Result<(), String>> {
        Box::pin(async { refuse("server-landing::capture_delivery (needs the branch and own-commit questions of server-worktrees)") })
    }
    fn node_measure(&self, _task_id: &str) -> cp::BoxFuture<Result<(), String>> {
        Box::pin(async { refuse("server-landing::NodeDeliveryMeter has no MeterPorts (nodes, tasks)") })
    }
    fn bounce_red(&self, _project_id: &str, _task_id: &str) -> cp::BoxFuture<Result<bool, String>> {
        Box::pin(async { refuse("server-tasks-api::bounceRed") })
    }
    fn after_delivery(&self, _project_id: &str, _task_id: &str) -> cp::BoxFuture<Result<(), String>> {
        Box::pin(async { refuse("server-tasks-api::afterDelivery") })
    }
    fn bounce_with_reason(&self, _project_id: &str, _task_id: &str, _why: &str, _no_outcome: bool) -> Result<bool, String> {
        refuse("server-tasks-api::bounceWithReason")
    }
    /// `None`: there is no repository to ask, or `gh` did not say.
    fn review_pr_mergeable(&self, task_id: &str, branch: &str) -> cp::BoxFuture<Option<String>> {
        let (host, task_id, branch) = (self.clone(), task_id.to_string(), branch.to_string());
        Box::pin(async move {
            host.desk(move |desk| {
                let repo = desk.delivery_ref(&task_id)?.repo_path;
                let argv = ["gh", "pr", "list", "--head", &branch, "--state", "open", "--json", "mergeable", "--limit", "1"];
                let out = desk.runner().run(&landing::Command { argv: &argv, cwd: Some(&repo), timeout: Duration::from_millis(CALL_TIMEOUT_MS), ..Default::default() });
                if out.code != 0 {
                    return None;
                }
                let listed: Value = serde_json::from_str(&out.stdout).ok()?;
                listed.get(0)?["mergeable"].as_str().filter(|s| !s.is_empty()).map(str::to_string)
            })
            .await
            .ok()
            .flatten()
        })
    }
    fn reviewer_covers(&self, project_id: &str) -> bool {
        cp::BounceDesk::reviewer_covers(self, project_id).is_ok_and(|covers| !covers.is_empty())
    }
    /// False without a repository or an answer: nothing is taken for green.
    fn github_ci_green(&self, task: &cp::SweepTask) -> cp::BoxFuture<bool> {
        let (host, task_id, commit) = (self.clone(), task.id.clone(), task.delivery_commit.clone().unwrap_or_default());
        Box::pin(async move {
            let Some(desk) = host.find::<LandingDesk>() else { return false };
            if commit.is_empty() {
                return false;
            }
            let found = desk.clone();
            let Ok(Some(found)) = tokio::task::spawn_blocking(move || found.delivery_ref(&task_id)).await else { return false };
            commit_ci_green(&RunnerSpawn(desk.runner().clone()), &found.repo_path, &commit).await
        })
    }
    fn ask_person(&self, task_id: &str, project_id: &str, question: &str) -> Result<(), String> {
        let args: UpdateArgs = reshape!(json!({
            "taskId": task_id, "actor": "human", "by": "system", "projectId": project_id, "patch": { "humanAsk": question },
        }))?;
        let asked = self.change(move |svc| svc.update(&args))?;
        self.0.ctx.events.publish(updated_frame(&asked));
        Ok(())
    }
    fn task(&self, task_id: &str) -> Option<cp::SweepTask> {
        self.read_now(|db| sweep_task(db, task_id)).unwrap_or_else(|e| {
            eprintln!("[review] card {task_id} unreadable: {e}");
            None
        })
    }
    fn broadcast_updated(&self, _project_id: &str, task_id: &str) {
        self.tell(task_id);
    }
    fn no_outcome_message(&self, commit: &str, tries: i64) -> String {
        red_bounce::no_outcome_message(commit, usize::try_from(tries).unwrap_or(0))
    }
    fn remeasure(&self, task_id: &str) -> Result<Option<cp::RemeasureRecord>, String> {
        let found = self.read_now(|db| retry_ceiling::get(db, &REMEASURE_COLUMNS, task_id))?;
        Ok(found.map(|r| cp::RemeasureRecord { commit: r.commit, at: r.at, tries: r.tries }))
    }
    fn set_remeasure(&self, task_id: &str, record: &cp::RemeasureRecord) -> Result<(), String> {
        let (id, record) = (task_id.to_string(), RetryRecord { commit: record.commit.clone(), at: record.at, tries: record.tries });
        self.write_now(move |db| retry_ceiling::set(db, &REMEASURE_COLUMNS, &id, &record))
    }
    fn warn(&self, line: &str) {
        eprintln!("{line}");
    }
}

// ---- ports::ci ----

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

impl ci::Contract for ReviewHost {
    fn is_ci_check(&self, cmd: &str) -> bool {
        board_contract::is_ci_evidence_check(cmd)
    }
    fn job_name(&self, cmd: &str) -> Option<String> {
        board_contract::ci_evidence_job_name(cmd).map(str::to_string)
    }
    fn workflow(&self, cmd: &str) -> Option<String> {
        board_contract::ci_evidence_workflow(cmd).map(str::to_string)
    }
}

impl ci::Priority for ReviewHost {
    fn low(&self, argv: &[String]) -> Vec<String> {
        low_priority::low_priority_argv(argv, low_priority::platform(), low_priority::knobs())
    }
}

impl ci::Git for ReviewHost {
    asynk!(fn run<'a, 'b, 'c, 'd, 'e, 'f>(&'z self, cwd: &'a str, args: &'b [&'c str], timeout_ms: u64, env: &'d [(&'e str, &'f str)]) -> ci::GitOutput {
        let cwd = PathBuf::from(cwd);
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        let env: Vec<(String, String)> = env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        tokio::task::spawn_blocking(move || {
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            let out = topics_server_worktrees::api::run_git(&cwd, &args, env, Duration::from_millis(timeout_ms));
            ci::GitOutput { code: i64::from(out.code), stdout: out.stdout, stderr: out.stderr }
        })
        .await
        .unwrap_or_else(|e| ci::GitOutput { code: 1, stdout: String::new(), stderr: e.to_string() })
    });
}

impl ci::Pictures for ReviewHost {
    fn preview_view(&self, files: &[String]) -> Option<String> {
        preview_api::pick_preview_view(files).map(|view| view.as_str().to_string())
    }
    fn is_durable_preview(&self, current: Option<&str>) -> bool {
        evidence_api::is_durable_preview_evidence(self, current, evidence_api::preview_file_exists)
    }
    // Not wired: `selectSpecs` of `scripts/check-e2e-touched.ts` is in no crate. Empty: it cannot tell.
    asynk!(fn related_specs<'a, 'b>(&'z self, _cwd: &'a str, _touched: &'b [String]) -> Vec<ci::SpecPick> {
        Vec::new()
    });
}

impl ReviewHost {
    /// The columns `routes/tasks-ci-phase.ts` writes with its own SQL.
    async fn card_sql(&self, sql: &'static str, values: Vec<Option<String>>) -> ci::Got<()> {
        self.write_card(move |svc| svc.db.execute(sql, rusqlite::params_from_iter(values)).map(drop).map_err(TaskError::from)).await
    }
}

impl ci::Board for ReviewHost {
    asynk!(fn get<'a, 'b>(&'z self, task_id: &'a str, project_id: Option<&'b str>) -> ci::Got<Option<ci::Card>> {
        let (id, project) = (task_id.to_string(), project_id.map(str::to_string));
        let Some(found) = self.read_card(move |svc| svc.get(&id, project.as_deref())).await? else { return Ok(None) };
        let comments = found.comments.iter().map(serde_json::to_value).collect::<Result<_, _>>().map_err(|e| e.to_string())?;
        Ok(Some(ci::Card { task: reshape!(found.task)?, comments }))
    });
    asynk!(fn add_comment<>(&'z self, comment: ci::NewComment) -> ci::Got<()> {
        let args: AddCommentArgs = reshape!(comment)?;
        self.write_card(move |svc| svc.add_comment(&args).map(drop)).await
    });
    asynk!(fn update<>(&'z self, update: ci::TaskUpdate) -> ci::Got<ci::Task> {
        let args: UpdateArgs = reshape!(update)?;
        reshape!(self.write_card(move |svc| svc.update(&args)).await?)
    });
    asynk!(fn set_land_intent<'a, 'b>(&'z self, task_id: &'a str, who: Option<&'b str>, in_ci: bool) -> ci::Got<ci::Task> {
        let (id, who) = (task_id.to_string(), who.map(str::to_string));
        reshape!(self.landing(move |board| records::set_land_intent(board, &id, who.as_deref(), in_ci)).await?)
    });
    asynk!(fn review_decision<'a, 'b, 'c, 'd>(&'z self, task_id: &'a str, decision: &'b str, comment: Option<&'c str>, project_id: &'d str) -> ci::Got<ci::Task> {
        let args = ReviewDecisionArgs {
            task_id: task_id.into(),
            by: "system".into(),
            decision: decision.into(),
            comment: comment.map(str::to_string),
            project_id: Some(project_id.into()),
            ..Default::default()
        };
        reshape!(self.write_card(move |svc| svc.review_decision(&args)).await?)
    });
    asynk!(fn settings<'a>(&'z self, project_id: &'a str) -> ci::Got<ci::BoardSettings> {
        let project = project_id.to_string();
        reshape!(self.read_card(move |svc| svc.get_board_settings(&project)).await?)
    });
    asynk!(fn rules<'a>(&'z self, project_id: &'a str) -> ci::Got<ci::WorkflowRules> {
        let project = project_id.to_string();
        let rules = self.read(move |db| Ok(topics_server_tasks::side::cards::workflow::read_workflow_rules(db, &project))).await?;
        reshape!(rules.map_err(|e| e.to_string())?)
    });
    asynk!(fn create<>(&'z self, task: ci::NewTask) -> ci::Got<ci::Task> {
        let input: CreateTaskInput = reshape!(task)?;
        reshape!(self.write_card(move |svc| svc.create(&input)).await?)
    });
    asynk!(fn merged_into_twin<'a, 'b, 'c, 'd, 'e>(&'z self, project_id: &'a str, text: &'b str, description: &'c str, created_by: &'d str, fingerprint: &'e str) -> ci::Got<bool> {
        let request = dedupe::AutomationCardRequest {
            project_id: project_id.into(),
            text: text.into(),
            description: Some(description.into()),
            created_by: created_by.into(),
            fingerprint: Some(fingerprint.into()),
            ..Default::default()
        };
        self.write_card(move |svc| {
            let verdict = dedupe::gate_automation_card(svc, &request, topics_server_core::js::now_ms(), &dedupe::GateEnv::from_env())?;
            Ok(matches!(verdict, dedupe::AutomationVerdict::Merged { .. }))
        })
        .await
    });
    asynk!(fn set_wait<'a, 'b, 'c>(&'z self, task_id: &'a str, reason: &'b str, since: &'c str) -> ci::Got<()> {
        let sql = "UPDATE tasks SET wait_reason = ?, wait_since = ?, wait_streak = 0 WHERE id = ?";
        self.card_sql(sql, vec![Some(reason.into()), Some(since.into()), Some(task_id.into())]).await
    });
    asynk!(fn clear_wait_and_checks<'a>(&'z self, task_id: &'a str) -> ci::Got<()> {
        let sql = "UPDATE tasks SET wait_reason = NULL, wait_since = NULL, wait_streak = 0, checks_state = NULL, checks_commit = NULL WHERE id = ?";
        self.card_sql(sql, vec![Some(task_id.into())]).await
    });
    asynk!(fn write_ci_after<'a, 'b>(&'z self, task_id: &'a str, mark: Option<&'b str>) -> ci::Got<()> {
        let sql = "UPDATE tasks SET ci_after = ? WHERE id = ?";
        self.card_sql(sql, vec![mark.map(str::to_string), Some(task_id.into())]).await
    });
    asynk!(fn leave_ci_stage<'a>(&'z self, task_id: &'a str) -> ci::Got<()> {
        let sql = "UPDATE tasks SET stage = NULL WHERE id = ? AND stage = 'ci'";
        self.card_sql(sql, vec![Some(task_id.into())]).await
    });
}

const RED_BOUNCE: &str = "server-shared::services::red_bounce";

/// `red-bounce.ts` is in no crate yet. Every answer here keeps a card where it
/// is: nothing is bounced, a person's word is assumed, no wait matches.
impl ci::Rounds for ReviewHost {
    fn max_auto_bounces(&self) -> i64 {
        0
    }
    fn is_person_word(&self, _comment: &Value) -> bool {
        true
    }
    fn bounces_since_human(&self, _comments: &[Value]) -> i64 {
        i64::MAX
    }
    fn verdict(&self, _card: &Value, _comments: &[Value], _turn_live: bool) -> ci::BounceVerdict {
        ci::BounceVerdict { bounce: false, round: 0, exhausted: false }
    }
    fn bounce_message(&self, _round: i64, _why: &str, _fail_lines: &[String]) -> String {
        not_wired(RED_BOUNCE)
    }
    fn exhausted_message(&self, _round: i64, _why: &str) -> String {
        not_wired(RED_BOUNCE)
    }
    fn scheduled_message(&self, _round: i64, _why: &str) -> String {
        not_wired(RED_BOUNCE)
    }
    fn main_red_note(&self) -> String {
        not_wired(RED_BOUNCE)
    }
    fn fresh_session_note(&self) -> String {
        not_wired(RED_BOUNCE)
    }
    /// Never empty: an empty prefix would match every reason.
    fn inherited_wait(&self) -> String {
        not_wired(RED_BOUNCE)
    }
    fn inherited_window_ms(&self) -> i64 {
        0
    }
    fn inherited_check(&self, _wait_reason: Option<&str>) -> Option<String> {
        None
    }
    /// True: a red that main may show is not sent back to the agent.
    fn main_shows_red(&self, _check: &str, _main_failed: &[String]) -> bool {
        true
    }
    fn inherited_red(&self, _failed: &[String], _main_failed: &[String], _others: &HashMap<String, i64>) -> Option<String> {
        None
    }
    fn checks_comment(&self, _checks: &[ci::CheckRun], _commit: Option<&str>) -> String {
        not_wired("server-shared (formatChecksComment on ci::CheckRun)")
    }
    fn fail_lines(&self, _checks: &[ci::CheckRun]) -> Vec<String> {
        vec![not_wired(RED_BOUNCE)]
    }
    /// True: a file whose place cannot be told needs a person.
    fn is_person_place(&self, _file: &str, _extra: &[Value]) -> bool {
        true
    }
    /// A command that fails: never read as a pass.
    fn scheduled_review_cmd(&self, _commit: &str) -> String {
        "echo 'not wired: server-metering::review (scheduledReviewCmd)' >&2; exit 97".to_string()
    }
    asynk!(fn note_stale_checks<'a, 'b, 'c>(&'z self, task_id: &'a str, checks_commit: Option<&'b str>, delivery_commit: &'c str) -> () {
        self.0.stale_checks.note(self, task_id, checks_commit, delivery_commit, |content| {
            let added = cp::BounceDesk::add_service_comment(self, task_id, content);
            if let Err(error) = &added {
                eprintln!("[review] stale checks note for {task_id}: {error}");
            }
            added
        });
    });
}

impl ci::Claims for ReviewHost {
    /// Needs `server-metering::review::ReviewPolicy`, not wired: no words, so no claim is reported.
    fn words(&self, _comments: &[Value]) -> String {
        String::new()
    }
    /// Not wired: `server-metering` keeps `claimed_main_shas` private. No claim is reported.
    fn claimed_shas(&self, _words: &str) -> Vec<String> {
        Vec::new()
    }
    /// Not wired: `server-metering` keeps `land_is_denied_in_words` private.
    fn denies_the_land(&self, _words: &str) -> bool {
        false
    }
    // Needs `server-metering::review::ReviewSystem`, not wired. `None`: could not tell.
    asynk!(fn false_claims<'a, 'b>(&'z self, _repo: &'a str, _words: &'b str) -> Option<Vec<String>> {
        None
    });
    asynk!(fn since_main<'a, 'b>(&'z self, _repo: &'a str, _commit: &'b str) -> Option<(i64, i64)> {
        None
    });
    fn note(&self, _claims: &[String], _commits: i64, _files: i64) -> String {
        not_wired("server-metering::review (mainClaimReviewNote)")
    }
}

impl ci::LandingPath for ReviewHost {
    fn stall_minutes(&self) -> i64 {
        STALL_MINUTES
    }
    asynk!(fn record<'a, 'b>(&'z self, task_id: &'a str, event: &'b str) -> () {
        let (id, event) = (task_id.to_string(), event.to_string());
        if let Err(error) = self.landing(move |board| records::path_mark(board, &id, &event)).await {
            eprintln!("[review] landing path of {task_id}: {error}");
        }
    });
    asynk!(fn stalled<'a>(&'z self, now_ms: i64, queued: &'a [(String, String)]) -> ci::Got<Vec<ci::StalledCard>> {
        let queued = queued.to_vec();
        self.read(move |db| {
            let held = |project: &str, task: &str| queued.iter().any(|(p, t)| p == project && t == task);
            let found = find_stalled_cards(db, now_ms, &held, STALL_MINUTES)?;
            Ok(found.into_iter().map(|c| ci::StalledCard { task_id: c.task_id, project_id: c.project_id, silent_minutes: c.silent_minutes, cause: c.cause }).collect())
        })
        .await
    });
}

/// `server/services/integration-queue.ts` (`server-capacity`) has no Rust
/// queue: nothing is queued, so nothing lands through it.
impl ci::IntegrationQueue for ReviewHost {
    fn request(&self, project_id: &str, task_id: &str) {
        eprintln!("[review] {task_id} of {project_id} not queued: {}", not_wired("server-capacity::createIntegrationQueue"));
    }
    fn pending(&self, _project_id: &str) -> Vec<String> {
        Vec::new()
    }
    asynk!(fn idle<'a>(&'z self, _project_id: &'a str) -> () {});
}

/// `server-system-around::integrations::integration_measure` needs a host
/// nobody wrote: the verdict is "unmeasured", never a pass.
impl ci::Integration for ReviewHost {
    asynk!(fn measure<'a, 'b, 'c>(&'z self, _repo: &'a str, _cards: &'b [(String, String)], _checks: &'c [ci::ReviewCheck]) -> ci::Measure {
        let why = not_wired("server-system-around::integrations::integration_measure::measure_integration");
        ci::Measure { verdict: "unmeasured".into(), why: Some(why), ..ci::Measure::default() }
    });
}

const ENQUEUE: &str = "server-landing::enqueueLand";

/// `landing-path.ts`.
const STALL_MINUTES: i64 = 60;

/// `commit_ci_green` of review on the landing's runner.
struct RunnerSpawn(Arc<BoundedRunner>);

impl Spawn for RunnerSpawn {
    fn run<'a, 'b, 'c, 'future>(&'a self, argv: &'b [String], cwd: &'c str, cap_ms: u64) -> Pin<Box<dyn Future<Output = Spawned> + Send + 'future>>
    where
        'a: 'future,
        'b: 'future,
        'c: 'future,
        Self: 'future,
    {
        let (runner, argv, cwd) = (self.0.clone(), argv.to_vec(), cwd.to_string());
        Box::pin(async move {
            let ran = tokio::task::spawn_blocking(move || {
                let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
                runner.run(&landing::Command { argv: &argv, cwd: Some(&cwd), timeout: Duration::from_millis(cap_ms), ..Default::default() })
            });
            match ran.await {
                Ok(out) => Spawned { code: i64::from(out.code), out: out.stdout, err: out.stderr },
                Err(e) => Spawned { code: 1, out: String::new(), err: e.to_string() },
            }
        })
    }
}

impl ci::Lands for ReviewHost {
    /// Only the queue mode: the other optional doors are behind nothing that
    /// works (`integration_repo` would feed the integration queue nobody built).
    fn offers(&self) -> ci::Offers {
        ci::Offers { merge_queue_mode: true, ..ci::Offers::default() }
    }
    // True: a card whose turn cannot be read is left alone.
    asynk!(fn turn_is_live<'a>(&'z self, _task: &'a ci::Task) -> bool {
        true
    });
    asynk!(fn land_direct<'a, 'b, 'c>(&'z self, _project_id: &'a str, _task_id: &'b str, _options: &'c ci::LandOptions) -> Value {
        json!({ "error": not_wired(ENQUEUE) })
    });
    asynk!(fn mark_land_pending<'a>(&'z self, task_id: &'a str) -> () {
        let id = task_id.to_string();
        if let Err(error) = self.write_card(move |svc| svc.record_landing_state(&id, "unlanded", &svc.ports.now(), false)).await {
            eprintln!("[review] land pending {task_id}: {error}");
        }
    });
    asynk!(fn when_landed<'a>(&'z self, task_id: &'a str) -> Option<ci::Got<Value>> {
        let task_id = task_id.to_string();
        match self.desk(move |desk| desk.queue.when_settled(&task_id)).await {
            Ok(ticket) => ticket.map(|t| serde_json::to_value(t).map_err(|e| e.to_string())),
            Err(e) => Some(Err(e)),
        }
    });
    asynk!(fn land_status<'a>(&'z self, task_id: &'a str) -> Option<ci::LandStatus> {
        let ticket = self.find::<LandingDesk>()?.status(task_id)?;
        let word = |v: Value| v.as_str().map(str::to_string);
        let phase = serde_json::to_value(ticket.phase).ok().and_then(word)?;
        Some(ci::LandStatus { phase, outcome: ticket.outcome.and_then(|o| serde_json::to_value(o).ok()).and_then(word) })
    });
    asynk!(fn try_auto_land<'a, 'b>(&'z self, _project_id: &'a str, _task_id: &'b str) -> ci::Got<()> {
        refuse(ENQUEUE)
    });
    asynk!(fn integration_repo<'a>(&'z self, task_id: &'a str) -> Option<String> {
        let task_id = task_id.to_string();
        self.desk(move |desk| desk.delivery_ref(&task_id).map(|found| found.repo_path)).await.ok().flatten()
    });
    asynk!(fn merge_queue_mode<'a>(&'z self, task_id: &'a str) -> ci::Got<String> {
        let task_id = task_id.to_string();
        let mode = self.desk(move |desk| desk.merge_queue_mode(&task_id)).await?;
        Ok(match mode {
            landing::QueueMode::On => "on",
            landing::QueueMode::Off => "off",
            landing::QueueMode::Unknown => "unknown",
        }
        .into())
    });
    asynk!(fn landed_by_pull_request<'a, 'b>(&'z self, task_id: &'a str, commit: &'b str) -> ci::Got<bool> {
        let (task_id, commit) = (task_id.to_string(), commit.to_string());
        self.desk(move |desk| desk.landed_by_pull_request(&task_id, &commit)).await?
    });
    asynk!(fn files_between<'a, 'b, 'c>(&'z self, _task_id: &'a str, _from: &'b str, _to: &'c str) -> Option<Vec<String>> {
        None
    });
    asynk!(fn resume<'a, 'b>(&'z self, _task_id: &'a str, _message: &'b str) -> ci::Got<()> {
        refuse("server-dispatcher::TaskDispatcher::resume")
    });
    asynk!(fn enter_todo<'a, 'b>(&'z self, _project_id: &'a str, task_id: &'b str) -> () {
        eprintln!("[review] enter todo {task_id}: {}", not_wired("server-dispatcher::TaskDispatcher::on_enter_todo"));
    });
}

impl ci::Models for ReviewHost {
    fn newest(&self, family: &str) -> String {
        topics_server_native_agent::access::newest_claude_id(family)
    }
}

impl ci::RerunStore for ReviewHost {
    asynk!(fn get<'a>(&'z self, task_id: &'a str) -> Option<ci::RerunRecord> {
        let id = task_id.to_string();
        match self.read(move |db| retry_ceiling::get(db, &RERUN_COLUMNS, &id)).await {
            Ok(found) => found.map(|r| ci::RerunRecord { commit: r.commit, at: r.at, tries: r.tries }),
            Err(e) => {
                eprintln!("[review] rerun record of {task_id} unreadable: {e}");
                None
            }
        }
    });
    asynk!(fn set<'a>(&'z self, task_id: &'a str, record: ci::RerunRecord) -> () {
        let id = task_id.to_string();
        let record = RetryRecord { commit: record.commit, at: record.at, tries: record.tries };
        if let Err(e) = self.db().write(move |db| retry_ceiling::set(db, &RERUN_COLUMNS, &id, &record)).await {
            eprintln!("[review] rerun record of {task_id} not written: {e}");
        }
    });
}

impl ci::Chats for ReviewHost {
    // A chat that cannot be read counts as open: a wait is never cancelled by a failure.
    asynk!(fn is_open<'a>(&'z self, session_key: &'a str) -> bool {
        let key = session_key.to_string();
        let archived = self.read(move |db| db.query_row("SELECT archived FROM topics WHERE session_key = ?1", [key], |r| r.get::<_, i64>(0)).optional()).await;
        match archived {
            Ok(row) => row == Some(0),
            Err(_) => true,
        }
    });
    asynk!(fn wake<'a, 'b, 'c>(&'z self, _wait_id: &'a str, _session_key: &'b str, _text: Option<&'c str>) -> ci::Got<ci::Wake> {
        refuse("server-attention::api::chat_wake (no ChatWakePorts in wire/attention.rs)")
    });
}

// ---- ports::evidence ----

impl ev::CommentAuthors for ReviewHost {
    fn agent_author(&self, id: Option<&str>) -> String {
        comment_author::agent_author(id)
    }
    fn canonical_agent_author(&self, author: Option<&str>) -> Option<String> {
        comment_author::canonical_agent_author(author)
    }
    fn unnamed_agent_ids(&self) -> Vec<String> {
        vec![comment_author::UNKNOWN_AGENT_ID.into(), comment_author::UNIDENTIFIED_AGENT_ID.into()]
    }
    fn is_person_speech(&self, kind: Option<&str>, author: Option<&str>, quiet: bool) -> bool {
        board_questions::is_person_speech(kind, author, Some(quiet))
    }
}

impl ev::MediaPaths for ReviewHost {
    fn is_delivery_sheet(&self, path: &str) -> bool {
        media_kind::is_delivery_sheet_path(Some(path))
    }
    fn is_auto_captured(&self, path: &str) -> bool {
        media_kind::is_auto_captured_preview(Some(path))
    }
    fn is_previewable(&self, path: &str) -> bool {
        media_kind::is_previewable_path(Some(path))
    }
}

impl ev::AskClasses for ReviewHost {
    fn parse(&self, raw: Option<&str>) -> Option<String> {
        ask_class::parse_ask_class(&Value::from(raw?)).map(str::to_string)
    }
    fn needs_person(&self, class: &str) -> Option<bool> {
        ask_class::ask_class_needs_person(class)
    }
    fn system_class(&self) -> String {
        ask_class::SYSTEM_ASK_CLASS.to_string()
    }
    fn person_classes(&self) -> Vec<String> {
        ask_class::PERSON_ASK_CLASSES.iter().map(|c| c.to_string()).collect()
    }
    fn block_asks_person(&self, text: &str) -> Option<bool> {
        board_questions::parse_question_block(text).map(|q| board_questions::question_asks_human(Some(&q.options)))
    }
}

impl ReviewHost {
    fn provider(&self, name: Option<&str>) -> Result<Arc<dyn topics_server_providers::Provider>, String> {
        let Some(registry) = self.find::<topics_server_providers::registry::Registry>() else {
            return refuse("server-providers::registry::Registry");
        };
        registry.get(name)
    }
}

impl ev::ModelRunner for ReviewHost {
    fn connected_provider(&self) -> ev::PortResult<Option<String>> {
        let provider = self.provider(None)?;
        Ok(provider.connected().then(|| provider.name().to_string()))
    }
    /// Not wired: `CHEAP_MODEL` of `server-system-around::integrations::backlog_triage` is private.
    fn cheap_model(&self, _provider: &str) -> Option<String> {
        None
    }
    async fn complete(&self, provider: &str, prompt: &str, options: &ev::CompletionOptions) -> ev::PortResult<Option<String>> {
        let provider = self.provider(Some(provider))?;
        let message = topics_server_providers::ChatMessage { role: topics_server_providers::ChatRole::User, content: prompt.to_string() };
        let options = topics_server_providers::CompletionOptions {
            model: options.model.clone(),
            reasoning_effort: options.reasoning_effort.clone(),
            timeout_ms: Some(options.timeout_ms),
            isolated: Some(options.isolated),
            purpose: options.purpose.clone(),
            ..Default::default()
        };
        let answer = provider.complete(vec![message], options).await.map_err(|e| e.to_string())?;
        match answer.error {
            Some(error) => Err(error),
            None => Ok(Some(answer.content)),
        }
    }
}

impl ev::PngCodec for ReviewHost {
    fn decode(&self, bytes: &[u8]) -> ev::PortResult<ev::Raster> {
        let raster = topics_server_system_around::product::png::decode_png(bytes)?;
        Ok(ev::Raster { width: raster.width as u32, height: raster.height as u32, data: raster.data })
    }
    fn encode(&self, raster: &ev::Raster) -> ev::PortResult<Vec<u8>> {
        let raster = topics_server_system_around::product::png::Raster { width: raster.width as _, height: raster.height as _, data: raster.data.clone() };
        topics_server_system_around::product::png::encode_png(&raster)
    }
}

impl ev::TaskCards for ReviewHost {
    fn file_exists(&self, path: &str) -> bool {
        Path::new(path).exists()
    }
    fn image_shape(&self, path: &str) -> Option<ev::ImageShape> {
        image_shape::image_shape(path).map(|s| ev::ImageShape { width: s.width, height: s.height, ratio: s.ratio })
    }
    fn card_max_ratio(&self) -> f64 {
        // `PREVIEW_CARD_MAX_RATIO` of `shared/board-base.ts`; `server-tasks` keeps its copy private.
        0.7
    }
    /// Not wired: `server-tasks` keeps `last_word_of_thread` private.
    fn last_word_of_thread(&self, _db: &Connection, _task_id: &str) -> Option<String> {
        None
    }
    /// `reviewNote` of `services/tasks/shared-core.ts`: a raw row, so that it
    /// wakes nobody, and the same words only once on a card.
    fn review_note(&self, task_id: &str, content: &str) -> ev::PortResult<()> {
        let board = self.board()?;
        let (id, content, note, at) = (task_id.to_string(), content.to_string(), board.uuid(), board.now());
        self.sql_on_card("review note", move |db| {
            let said = db
                .query_row("SELECT 1 FROM task_comments WHERE task_id = ? AND kind = 'review-note' AND content = ? LIMIT 1", [&id, &content], |_| Ok(()))
                .optional()?;
            if said.is_none() {
                db.execute(
                    "INSERT INTO task_comments (id, task_id, author, content, mentions, media, kind, created_at) VALUES (?, ?, 'system', ?, NULL, NULL, 'review-note', ?)",
                    [&note, &id, &content, &at],
                )?;
                db.execute("UPDATE tasks SET updated_at = ? WHERE id = ?", [&at, &id])?;
            }
            Ok(())
        })
    }
    fn duplicate_preview_note(&self, other_title: &str) -> String {
        person_copy::duplicate_preview_note(other_title)
    }
    /// No sheet is drawn while its summary cannot be read (`last_word_of_thread`).
    fn draws_sheets(&self) -> bool {
        false
    }
    fn render_sheet(&self, data: &ev::DeliverySheetData) -> ev::PortResult<String> {
        Ok(sheet::render_delivery_sheet(&sheet::DeliverySheetData {
            task_id: data.task_id.clone(),
            title: data.title.clone(),
            branch: data.branch.clone(),
            files_changed: data.files_changed,
            subtasks_done: i64::try_from(data.subtasks_done).unwrap_or(i64::MAX),
            subtasks_total: i64::try_from(data.subtasks_total).unwrap_or(i64::MAX),
            labels: data.labels.clone(),
            summary: data.summary.clone(),
            uncommitted_files: data.uncommitted_files,
        }))
    }
    fn write_sheet(&self, task_id: &str, svg: &str) -> ev::PortResult<Option<String>> {
        // The id is a file name here.
        if task_id.is_empty() || task_id.contains(['/', '\\']) || task_id.contains("..") {
            return Ok(None);
        }
        Ok(sheet::write_sheet(&self.0.ctx.data_dir, task_id, svg).map(|path| path.to_string_lossy().into_owned()))
    }
    fn set_sheet_preview(&self, task_id: &str, path: &str) -> ev::PortResult<()> {
        let (id, path, at) = (task_id.to_string(), path.to_string(), self.board()?.now());
        self.sql_on_card("sheet preview", move |db| db.execute("UPDATE tasks SET preview_image = ?, updated_at = ? WHERE id = ?", [&path, &at, &id]).map(drop))
    }
    fn set_promoted_preview(&self, task_id: &str, path: &str) -> ev::PortResult<()> {
        let (id, path, at) = (task_id.to_string(), path.to_string(), self.board()?.now());
        self.sql_on_card("promoted preview", move |db| {
            db.execute("UPDATE tasks SET preview_image = ?, preview_retired_at = NULL, preview_retired_reason = NULL, updated_at = ? WHERE id = ?", [&path, &at, &id]).map(drop)
        })
    }
}

impl ev::ChatTexts for ReviewHost {
    fn readable_error_text(&self, raw: &str) -> String {
        error_text::readable_error_text(raw)
    }
    fn readable_answers(&self, raw: &str) -> String {
        topics_server_chat::resume::shared_open_questions::readable_answers(raw)
    }
    fn machine_row_sql(&self) -> String {
        MACHINE_ROW_SQL.to_string()
    }
}

impl ev::ChannelBridge for ReviewHost {
    fn channels_db_path(&self) -> PathBuf {
        let env = topics_server_shared::api::process_env();
        PathBuf::from(topics_server_shared::api::channels_db_path(&env, &self.0.ctx.home.to_string_lossy()))
    }
    fn card_threads(&self, card_id: &str) -> Vec<ev::CardThread> {
        let path = ev::ChannelBridge::channels_db_path(self);
        let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY;
        let Ok(db) = Connection::open_with_flags(path, flags) else { return Vec::new() };
        let rows = topics_server_agents::channels::card_threads(&db, card_id);
        rows.as_array().map(|rows| rows.iter().filter_map(|row| serde_json::from_value(row.clone()).ok()).collect()).unwrap_or_default()
    }
    async fn link_card_topic(&self, card_id: &str, topic_id: &str) -> ev::PortResult<()> {
        let sql = "UPDATE tasks SET channel_topic_id = ? WHERE id = ? AND channel_topic_id IS NULL";
        self.card_sql(sql, vec![Some(topic_id.into()), Some(card_id.into())]).await
    }
}

impl ev::ProofTools for ReviewHost {
    async fn diff_names(&self, cwd: &Path, base_ref: &str) -> Vec<String> {
        evidence_api::git_diff_names(cwd, base_ref, "HEAD").await
    }
    async fn screenshot(&self, _url: &str, _out: &Path, _width: u32, _quality: u8) -> ev::PortResult<bool> {
        refuse(CAPTURE)
    }
    async fn run_git(&self, cwd: &Path, args: &[String], timeout_ms: u64, identity: bool) -> ev::GitOutcome {
        let (cwd, args) = (cwd.to_path_buf(), args.to_vec());
        tokio::task::spawn_blocking(move || {
            let env = if identity { topics_server_files::exec::identity_env(&cwd) } else { Vec::new() };
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            let out = topics_server_worktrees::api::run_git(&cwd, &args, env, Duration::from_millis(timeout_ms));
            ev::GitOutcome { code: out.code, stderr: out.stderr }
        })
        .await
        .unwrap_or_else(|e| ev::GitOutcome { code: 1, stderr: e.to_string() })
    }
    fn log(&self, message: &str, error: Option<&str>) {
        eprintln!("{message} {}", error.unwrap_or_default());
    }
}

impl ev::DeliveryFiles for ReviewHost {
    /// `None`: no branch to ask about, or git could not say.
    async fn files(&self, task_id: &str, commit: &str) -> ev::PortResult<Option<Vec<String>>> {
        let (task_id, commit) = (task_id.to_string(), commit.to_string());
        self.desk(move |desk| {
            let repo = desk.delivery_ref(&task_id)?.repo_path;
            landing_files(Git::land(desk.runner().as_ref()), &repo, &commit, "main")
        })
        .await
    }
}

const ADMISSION: &str = "server-dispatcher (admission readings)";

impl ev::AdmissionReadings for ReviewHost {
    type Cap = ();
    fn drain_block(&self) -> ev::PortResult<Option<String>> {
        refuse(ADMISSION)
    }
    fn frozen_count(&self) -> ev::PortResult<f64> {
        refuse(ADMISSION)
    }
    fn floor_verdict(&self) -> ev::PortResult<Option<ev::FloorVerdict>> {
        refuse(ADMISSION)
    }
    fn global_cap(&self) -> ev::PortResult<()> {
        refuse(ADMISSION)
    }
    fn counts_resources(&self, _cap: &()) -> bool {
        false
    }
    fn budget_verdict(&self, _cap: &()) -> ev::PortResult<Option<ev::BudgetVerdict>> {
        refuse(ADMISSION)
    }
    fn project_paused(&self) -> ev::PortResult<bool> {
        refuse(ADMISSION)
    }
    fn memory_clause(&self, _verdict: &ev::AdmissionVerdict, _mem: &ev::MemoryUse) -> ev::PortResult<Option<String>> {
        refuse(ADMISSION)
    }
}

// ---- ports::preview ----

const CAPTURE: &str = "server-browser: no headless WebKit capture engine";
const LSOF: [&str; 2] = ["lsof", "/usr/sbin/lsof"];
const PAGE_CAP: usize = 200_000;

/// The stdout of a short command, "" when it fails or takes too long.
async fn short_output(program: &str, args: &[&str]) -> Option<String> {
    let run = tokio::process::Command::new(program).args(args).stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).output();
    match tokio::time::timeout(Duration::from_secs(2), run).await {
        Ok(Ok(out)) => Some(String::from_utf8_lossy(&out.stdout).into_owned()),
        Ok(Err(_)) => None,
        Err(_) => Some(String::new()),
    }
}

async fn lsof(args: &[&str]) -> String {
    for bin in LSOF {
        if let Some(out) = short_output(bin, args).await {
            return out;
        }
    }
    String::new()
}

/// The last 4 KB of what a child writes, on both streams.
#[derive(Clone, Default)]
struct Tail(Arc<Mutex<Vec<u8>>>);

impl Tail {
    fn push(&self, bytes: &[u8]) {
        let mut held = lock(&self.0);
        held.extend_from_slice(bytes);
        let extra = held.len().saturating_sub(4096);
        held.drain(..extra);
    }
    fn text(&self) -> String {
        String::from_utf8_lossy(&lock(&self.0)).into_owned()
    }
    fn follow(&self, stream: Option<impl Read + Send + 'static>) {
        let Some(mut stream) = stream else { return };
        let tail = self.clone();
        std::thread::spawn(move || {
            let mut chunk = [0u8; 4096];
            while let Ok(n @ 1..) = stream.read(&mut chunk) {
                tail.push(&chunk[..n]);
            }
        });
    }
}

struct Server {
    child: Mutex<Child>,
    tail: Tail,
}

impl pv::PreviewProcess for Server {
    fn pid(&self) -> Option<u32> {
        Some(lock(&self.child).id())
    }
    fn alive(&self) -> bool {
        matches!(lock(&self.child).try_wait(), Ok(None))
    }
    fn kill(&self) -> pv::HostResult<()> {
        let mut child = lock(&self.child);
        if matches!(child.try_wait(), Ok(None)) {
            child.kill().map_err(|e| pv::HostError(e.to_string()))?;
            let _ = child.wait();
        }
        Ok(())
    }
    fn tail(&self) -> String {
        self.tail.text()
    }
}

fn start_child(argv: &[String], cwd: &str, env: &BTreeMap<String, String>) -> pv::HostResult<Server> {
    let Some((program, args)) = argv.split_first() else { return Err(pv::HostError("empty command".into())) };
    let mut child = Command::new(program)
        .args(args)
        .current_dir(cwd)
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| pv::HostError(e.to_string()))?;
    let tail = Tail::default();
    tail.follow(child.stdout.take());
    tail.follow(child.stderr.take());
    Ok(Server { child: Mutex::new(child), tail })
}

/// `GET` over plain HTTP, for a preview on this machine: status, location, body.
async fn http_get(url: &str, body_cap: usize) -> Option<(u16, Option<String>, String)> {
    let rest = url.strip_prefix("http://")?;
    let (authority, path) = match rest.find(['/', '?']) {
        Some(at) => (&rest[..at], &rest[at..]),
        None => (rest, "/"),
    };
    let path = if path.starts_with('/') { path.to_string() } else { format!("/{path}") };
    let address = if authority.contains(':') { authority.to_string() } else { format!("{authority}:80") };
    if path.contains(['\r', '\n', ' ']) || address.contains(['\r', '\n', ' ', '@']) {
        return None;
    }
    let mut stream = tokio::net::TcpStream::connect(&address).await.ok()?;
    let request = format!("GET {path} HTTP/1.0\r\nHost: {authority}\r\nConnection: close\r\nAccept: */*\r\n\r\n");
    stream.write_all(request.as_bytes()).await.ok()?;
    let mut answer = Vec::new();
    let mut chunk = [0u8; 8192];
    // Header room on top of the body; a server that keeps the socket open is cut by the caller's deadline.
    while answer.len() < body_cap + 16_384 {
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => answer.extend_from_slice(&chunk[..n]),
        }
        if body_cap == 0 && answer.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
    }
    let split = answer.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = String::from_utf8_lossy(&answer[..split]).into_owned();
    let status = head.split_whitespace().nth(1)?.parse().ok()?;
    let location = head.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("location").then(|| value.trim().to_string())
    });
    let mut body = answer[split + 4..].to_vec();
    body.truncate(body_cap);
    Some((status, location, String::from_utf8_lossy(&body).into_owned()))
}

impl pv::PreviewHost for ReviewHost {
    async fn worktree_of(&self, task_id: &str) -> pv::HostResult<Option<preview_api::PreviewWorktree>> {
        let id = task_id.to_string();
        Ok(self.read(move |db| card_worktree(db, &id, hostname().as_deref())).await?)
    }
    async fn worktree_of_topic(&self, topic_id: &str) -> pv::HostResult<Option<preview_api::PreviewWorktree>> {
        let id = topic_id.to_string();
        Ok(self.read(move |db| topic_worktree(db, &id)).await?)
    }
    async fn touches_interface(&self, wt: &preview_api::PreviewWorktree) -> pv::HostResult<bool> {
        Ok(preview_api::worktree_touches_interface(self, &wt.abs_path, "main").await)
    }
    /// The command of `TOPICS_PREVIEW_CMD`; a `package.json` script needs the
    /// project scripts, which are not wired here.
    fn resolve_command(&self, _source_id: &str, wt: &preview_api::PreviewWorktree) -> pv::HostResult<Option<preview_api::PreviewCommand>> {
        match preview_api::resolve_preview_command(&wt.abs_path, &|name| std::env::var(name).ok(), self) {
            Some(command) if command.cmd.is_empty() => host_refuse("server-shared::server::project_scripts::run_script_argv"),
            command => Ok(command),
        }
    }
    /// The memory floor of the cards is unknown, so no new server is admitted.
    async fn admit_chat_preview(&self) -> pv::HostResult<Option<String>> {
        host_refuse("server-dispatcher: dispatch resource block (memory floor)")
    }

    fn spawn(&self, argv: &[String], cwd: &str, env: &BTreeMap<String, String>) -> pv::HostResult<Arc<dyn pv::PreviewProcess>> {
        Ok(Arc::new(start_child(argv, cwd, env)?))
    }
    async fn run_step(
        &self,
        argv: &[String],
        cwd: &str,
        env: &BTreeMap<String, String>,
        timeout_ms: i64,
        signal: Option<&preview_api::AbortSignal>,
    ) -> pv::HostResult<preview_api::StepOutcome> {
        let server = match start_child(argv, cwd, env) {
            Ok(server) => server,
            Err(error) => return Ok(preview_api::StepOutcome { ok: false, tail: error.0 }),
        };
        let deadline = tokio::time::Instant::now() + Duration::from_millis(u64::try_from(timeout_ms).unwrap_or(0));
        loop {
            let ended = lock(&server.child).try_wait().map_err(|e| pv::HostError(e.to_string()))?;
            if let Some(status) = ended {
                // The reader threads may still hold the last lines.
                tokio::time::sleep(Duration::from_millis(20)).await;
                return Ok(preview_api::StepOutcome { ok: status.success(), tail: server.tail.text() });
            }
            let aborted = signal.is_some_and(preview_api::AbortSignal::is_aborted);
            if aborted || tokio::time::Instant::now() >= deadline {
                // An install or a build spawns its own children: the whole tree goes.
                if let Some(pid) = pv::PreviewProcess::pid(&server) {
                    topics_server_fleet::processes::tree::kill_process_tree(pid, KILL_GRACE, false).await;
                }
                let _ = pv::PreviewProcess::kill(&server);
                return Ok(preview_api::StepOutcome { ok: false, tail: server.tail.text() });
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    async fn kill_tree(&self, pid: u32) -> pv::HostResult<()> {
        topics_server_fleet::processes::tree::kill_process_tree(pid, KILL_GRACE, false).await;
        Ok(())
    }
    async fn listener_pid(&self, port: u16) -> pv::HostResult<Option<u32>> {
        let out = lsof(&["-nP", &format!("-iTCP:{port}"), "-sTCP:LISTEN", "-t"]).await;
        Ok(out.split_whitespace().filter_map(|w| w.parse().ok()).find(|pid| *pid > 0))
    }
    async fn process_cwd(&self, pid: u32) -> pv::HostResult<Option<String>> {
        if let Ok(cwd) = tokio::fs::read_link(format!("/proc/{pid}/cwd")).await {
            return Ok(Some(cwd.to_string_lossy().into_owned()));
        }
        let out = lsof(&["-a", "-p", &pid.to_string(), "-d", "cwd", "-Fn"]).await;
        Ok(out.lines().find(|l| l.starts_with("n/")).map(|l| l[1..].to_string()))
    }
    async fn real_path(&self, path: &str) -> Option<String> {
        tokio::fs::canonicalize(path).await.ok().map(|p| p.to_string_lossy().into_owned())
    }
    /// An error without the Processes registry, so that the orphan sweep stops
    /// before it can close a server somebody else claims.
    async fn known_worktree_paths(&self) -> pv::HostResult<Vec<String>> {
        if self.claimed().is_none() {
            return host_refuse("server-fleet::api::commands::Commands (the Processes panel)");
        }
        let paths = self.read(|db| db.prepare("SELECT abs_path FROM worktrees")?.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()).await?;
        Ok(paths.into_iter().filter(|p| !p.is_empty()).collect())
    }
    async fn protected_pids(&self) -> pv::HostResult<Vec<u32>> {
        let Some(claimed) = self.claimed() else { return host_refuse("server-fleet::api::commands::Commands") };
        let tracked = tokio::task::spawn_blocking(move || (claimed.0)()).await.map_err(|e| pv::HostError(e.to_string()))?;
        let mut pids = Vec::new();
        for pid in tracked {
            pids.push(pid);
            pids.extend(topics_server_fleet::processes::tree::descendant_pids(pid, false).await);
        }
        Ok(pids)
    }
    /// Not wired: `server-fleet::Commands` has no door for a preview. It is not listed in the panel.
    async fn register_process(&self, entry: &preview_api::RegisteredPreview) {
        eprintln!("[preview] {} on :{}: {}", entry.source_id, entry.port, not_wired("server-fleet: registerPreviewProcess"));
    }
    async fn unregister_process(&self, _source_id: &str) {}

    async fn probe(&self, url: &str) -> pv::HostResult<bool> {
        Ok(matches!(tokio::time::timeout(Duration::from_secs(3), http_get(url, 0)).await, Ok(Some(_))))
    }
    async fn fetch_page(&self, url: &str) -> Option<preview_api::PreviewPage> {
        let follow = async {
            let mut url = url.to_string();
            for _ in 0..10 {
                let (status, location, body) = http_get(&url, PAGE_CAP).await?;
                match location.filter(|_| (300..400).contains(&status)) {
                    Some(next) if next.starts_with('/') => {
                        let origin = url["http://".len()..].split(['/', '?']).next().unwrap_or_default().to_string();
                        url = format!("http://{origin}{next}");
                    }
                    Some(next) if preview_api::is_local_url(&next) => url = next,
                    _ => return Some(preview_api::PreviewPage { status, body }),
                }
            }
            None
        };
        tokio::time::timeout(Duration::from_secs(5), follow).await.ok().flatten()
    }
    fn read_deep_link(&self, file: &str) -> pv::HostResult<Option<String>> {
        Ok(std::fs::read_to_string(file).ok().map(|t| t.trim().to_string()).filter(|t| !t.is_empty()))
    }
    fn ensure_media_dir(&self) -> pv::HostResult<()> {
        std::fs::create_dir_all(media_dir(&self.0.ctx)).map_err(|e| pv::HostError(e.to_string()))
    }
    async fn screenshot(&self, _url: &str, _out_path: &str, _width: u32) -> pv::HostResult<bool> {
        host_refuse(CAPTURE)
    }
    fn screenshot_failure(&self) -> Option<String> {
        Some(not_wired(CAPTURE))
    }
    /// True: a picture nobody can inspect is not shown as evidence.
    fn blank_shot(&self, _path: &str) -> pv::HostResult<bool> {
        Ok(true)
    }
    async fn empty_app_shell(&self, _url: &str) -> bool {
        false
    }

    async fn current_output_url(&self, task_id: &str) -> pv::HostResult<Option<String>> {
        Ok(self.card_text(task_id, "output_url").await?)
    }
    async fn set_output_url(&self, task_id: &str, url: Option<&str>) -> pv::HostResult<()> {
        self.verifier_patch(task_id, json!({ "outputUrl": url })).await
    }
    async fn current_preview_image(&self, task_id: &str) -> pv::HostResult<Option<String>> {
        Ok(self.card_text(task_id, "preview_image").await?)
    }
    async fn set_preview_image(&self, task_id: &str, path: &str) -> pv::HostResult<()> {
        self.verifier_patch(task_id, json!({ "previewImage": path })).await
    }
    async fn retire_preview(&self, task_id: &str, reason: &str) -> pv::HostResult<()> {
        let (id, reason) = (task_id.to_string(), reason.to_string());
        match self.landing(move |board| records::retire_preview(board, &id, &reason).map(drop)).await {
            Ok(()) => self.tell(task_id),
            // Bun says it and goes on.
            Err(error) => eprintln!("[preview] retirePreview {error}"),
        }
        Ok(())
    }
    async fn add_review_note(&self, task_id: &str, note: preview_api::ReviewNote) -> pv::HostResult<()> {
        let kind = match note.kind {
            preview_api::NoteKind::ReviewNote => "review-note",
            preview_api::NoteKind::Service => "service",
        };
        let args: AddCommentArgs = reshape!(json!({
            "taskId": task_id, "author": "verifier", "content": note.content, "media": note.media, "kind": kind,
            "replaces": (!note.replaces.is_empty()).then_some(note.replaces),
        }))?;
        match self.write_card(move |svc| svc.add_comment(&args).map(drop)).await {
            Ok(()) => self.tell(task_id),
            Err(error) => eprintln!("[preview] addReviewNote {error}"),
        }
        Ok(())
    }
    async fn post_chat_message(&self, _topic_id: &str, _content: &str, _media: &[String]) -> pv::HostResult<()> {
        host_refuse("server-prompt::thread::Thread::append_local_message (no Thread ports wired)")
    }

    /// Any existing file on the card is kept, unless a person asked for a new shot.
    fn holds_own_evidence(&self, current: Option<&str>, explain: bool) -> bool {
        evidence_api::holds_own_evidence(self, current, explain, evidence_api::preview_file_exists)
    }
    async fn needs_visual_proof(&self, task_id: &str, wt: &preview_api::PreviewWorktree) -> pv::HostResult<bool> {
        let base = evidence_api::proof_base_ref(self.card_text(task_id, "base_branch").await?.as_deref());
        Ok(evidence_api::has_touched_ui_files(self, Path::new(&wt.abs_path), &base).await?)
    }
    async fn write_visual_proof(&self, request: preview_api::VisualProofRequest<'_>) -> pv::HostResult<Option<String>> {
        let base_ref = evidence_api::proof_base_ref(self.card_text(request.task_id, "base_branch").await?.as_deref());
        let proof = evidence_api::ProofRequest {
            cwd: PathBuf::from(&request.wt.abs_path),
            base_ref,
            url: request.url.map(str::to_string),
            branch_name: request.wt.branch_name.clone(),
            unavailable_reason: request.unavailable_reason.map(str::to_string),
        };
        Ok(match evidence_api::write_visual_proof(self, &proof).await? {
            Some(evidence_api::VisualProofResult::Failed { failure }) => Some(failure),
            _ => None,
        })
    }

    fn log(&self, message: &str, error: Option<&str>) {
        eprintln!("{message} {}", error.unwrap_or_default());
    }
}

impl ReviewHost {
    /// `setOutputUrl` and `setPreviewImage` of `boot/preview-delivery.ts`: the
    /// verifier's patch. A card that is gone or refuses it is only logged.
    async fn verifier_patch(&self, task_id: &str, patch: Value) -> pv::HostResult<()> {
        let id = task_id.to_string();
        let Some(found) = self.read_card(move |svc| svc.get(&id, None)).await? else { return Ok(()) };
        let args: UpdateArgs = reshape!(json!({
            "taskId": task_id, "actor": "agent", "by": "verifier", "projectId": found.task.project_id, "patch": patch,
        }))?;
        match self.write_card(move |svc| svc.update(&args)).await {
            Ok(task) => self.0.ctx.events.publish(updated_frame(&task)),
            Err(error) => eprintln!("[preview] card {task_id} not updated: {error}"),
        }
        Ok(())
    }
}

/// `project-scripts.ts` is empty in `server-shared`: no command comes out of
/// these, and no install is ever run.
impl pv::ProjectTools for ReviewHost {
    fn install_argv(&self, _dir: &str) -> Vec<String> {
        Vec::new()
    }
    fn run_script_argv(&self, _dir: &str, _script: &str) -> Vec<String> {
        Vec::new()
    }
    fn package_manager_missing(&self, _dir: &str) -> bool {
        true
    }
    /// `None`: a preview never moves to another machine without the install command.
    fn which(&self, _bin: &str) -> Option<String> {
        None
    }
}

impl pv::GitOut for ReviewHost {
    async fn git_out(&self, cwd: &str, args: &[&str]) -> String {
        let out = ci::Git::run(self, cwd, args, 60_000, &[]).await;
        if out.code == 0 { out.stdout } else { String::new() }
    }
}

impl pv::TopicCommands for ReviewHost {
    fn stop_topic_command_processes(&self, topic_id: &str) {
        match self.find::<Commands>() {
            Some(commands) => drop(commands.stop_topic_command_processes(topic_id)),
            None => eprintln!("[review] commands of {topic_id} not stopped: {}", not_wired("server-fleet::api::commands::Commands")),
        }
    }
}

/// No WebKit driver: every way to a browser ends in the same refusal.
pub(crate) enum NoBrowser {}

impl pv::CaptureEngine for ReviewHost {
    type Browser = NoBrowser;
    async fn load(&self) -> pv::HostResult<()> {
        host_refuse(CAPTURE)
    }
    async fn launch(&self) -> pv::HostResult<NoBrowser> {
        host_refuse(CAPTURE)
    }
    async fn install(&self) -> pv::HostResult<i32> {
        host_refuse(CAPTURE)
    }
}

impl pv::CaptureBrowser for NoBrowser {
    type Page = NoBrowser;
    fn is_connected(&self) -> bool {
        match *self {}
    }
    async fn new_context(&self, _width: u32, _height: u32) -> pv::HostResult<NoBrowser> {
        match *self {}
    }
    async fn close(&self) -> pv::HostResult<()> {
        match *self {}
    }
}

impl pv::CapturePage for NoBrowser {
    async fn open_page(&self) -> pv::HostResult<()> {
        match *self {}
    }
    async fn goto(&self, _url: &str, _timeout_ms: u64) -> pv::HostResult<()> {
        match *self {}
    }
    async fn screenshot(&self, _path: &str, _jpeg_quality: Option<u8>) -> pv::HostResult<()> {
        match *self {}
    }
    async fn inner_text(&self) -> pv::HostResult<String> {
        match *self {}
    }
    async fn close(&self) -> pv::HostResult<()> {
        match *self {}
    }
}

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

pub fn install(app: &Arc<App>) {
    let host = ReviewHost::new(app);
    app.services.put(Arc::new(host.clone()));
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
    let lanes = checks_lanes(std::env::var("TOPICS_CHECKS_LANES").ok().as_deref(), cores);
    app.services.put(Arc::new(ChecksGate::new(Arc::new(host.clone()), lanes)));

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

/// Said once at start: the watchers Bun arms for this area that stay off here.
const NOT_ARMED: &str = "[review] not armed: pull request waits (not wired: server-attention::chat_wake); review sweep, auto-land sweep and the watch of main's CI (not wired: server-tasks-api::runChecksGate, server-landing::enqueueLand, server-dispatcher); periodic sweep of the checks lights (not wired: server-tasks-api::settleDelivery)";

pub fn start(app: &Arc<App>) {
    static SAID: std::sync::Once = std::sync::Once::new();
    SAID.call_once(|| eprintln!("{NOT_ARMED}"));
    clear_dead_lights(app);
    arm_orphan_sweep(app, ORPHAN_SWEEP_DELAY);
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

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU32, Ordering};

    use topics_server_review::ports::checks::{BounceDesk, ReviewDesk, SlotLines};
    use topics_server_review::ports::ci::{Board, Chats, Git, Integration, LandingPath, Lands, RerunStore, Rounds};
    use topics_server_review::ports::evidence::{ChannelBridge, TaskCards};
    use topics_server_review::ports::preview::{PreviewHost, PreviewProcess};

    use super::*;

    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            static NEXT: AtomicU32 = AtomicU32::new(0);
            let path = std::env::temp_dir().join(format!("wire-review-{name}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
            std::fs::create_dir_all(&path).unwrap();
            Self(std::fs::canonicalize(path).unwrap())
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// An app on a database with the real schema.
    fn app(folder: &Folder) -> Arc<App> {
        let data = folder.0.join("data");
        let options = topics_server_db::OpenOptions {
            data_dir: data.clone(),
            migrations: topics_server_db::MigrationSource::Embedded,
            retired: false,
            fenced: false,
        };
        drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
        let file = topics_server_db::database_file_path(&data, false);
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = Ctx {
            db: Db::new(Some(file), [topics_server_core::SOLE_WRITER.to_string()]),
            home: folder.0.join("home"),
            data_dir: data,
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        App::build(ctx, folder.0.clone(), 1)
    }

    fn host(app: &Arc<App>) -> Arc<ReviewHost> {
        app.services.get::<ReviewHost>()
    }

    /// Fixtures, on a connection of their own: the rows point at others the test does not need.
    async fn sql(app: &Arc<App>, statements: String) {
        let db = Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
        db.busy_timeout(Duration::from_secs(10)).unwrap();
        db.execute_batch(&format!("PRAGMA foreign_keys = OFF; {statements}")).unwrap();
    }

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"]).args(args).current_dir(dir).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    /// A repository with one commit and one uncommitted and one untracked file.
    fn repository(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        git(dir, &["init", "-q", "-b", "main"]);
        std::fs::write(dir.join("work.txt"), "one\n").unwrap();
        git(dir, &["add", "work.txt"]);
        git(dir, &["commit", "-qm", "one"]);
        std::fs::write(dir.join("work.txt"), "unsaved\n").unwrap();
        std::fs::write(dir.join("new.txt"), "untracked\n").unwrap();
    }

    fn unsaved_work_is_there(dir: &Path) {
        assert_eq!(std::fs::read_to_string(dir.join("work.txt")).unwrap(), "unsaved\n");
        assert_eq!(git(dir, &["status", "--porcelain"]), " M work.txt\n?? new.txt\n");
    }

    #[tokio::test]
    async fn the_public_services_are_in_the_registry() {
        let folder = Folder::new("services");
        let app = app(&folder);
        assert!(app.services.find::<ReviewHost>().is_some());
        assert!(app.services.find::<ChecksGate>().is_some());
        assert!(app.services.find::<Previews>().is_some());
        assert!(app.services.find::<ChatWiring>().is_some());
        assert!(app.services.find::<PreviewTexts>().is_some());
        assert!(app.services.find::<Previews>().unwrap().list_chats().is_empty());
    }

    #[tokio::test]
    async fn what_has_no_neighbour_says_so_and_never_reads_as_done() {
        let folder = Folder::new("refusals");
        let app = app(&folder);
        let host = host(&app);
        let said = |e: String| assert!(e.starts_with("not wired: server-"), "{e}");
        said(ReviewDesk::bounce_red(&*host, "p", "t").await.unwrap_err());
        said(Lands::try_auto_land(&*host, "p", "t").await.unwrap_err());
        // No land was ever queued: there is none to wait for and none to report.
        assert!(Lands::when_landed(&*host, "t").await.is_none());
        assert!(Lands::land_status(&*host, "t").await.is_none());
        said(Chats::wake(&*host, "w", "s", None).await.unwrap_err());
        said(PreviewHost::admit_chat_preview(&*host).await.unwrap_err().0);
        // Signatures without an error: the answer that leaves the work where it is.
        assert!(!Rounds::verdict(&*host, &Value::Null, &[], false).bounce);
        assert!(Lands::turn_is_live(&*host, &ci::Task::default()).await);
        let measure = Integration::measure(&*host, "/repo", &[], &[]).await;
        assert_eq!(measure.verdict, "unmeasured");
        assert!(!ReviewDesk::github_ci_green(&*host, &cp::SweepTask::default()).await);
    }

    fn column(app: &Arc<App>, sql: &str) -> Option<String> {
        let db = Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
        db.busy_timeout(Duration::from_secs(10)).unwrap();
        db.query_row(sql, [], |r| r.get::<_, Option<String>>(0)).optional().unwrap().flatten()
    }

    const CARDS: &str = "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, checks_state, delivery_commit) VALUES
        ('t1','p','one','review','x','x','running','abc1234567'), ('t2','p','two','review','x','x','running',NULL);";

    #[tokio::test(flavor = "multi_thread")]
    async fn the_cards_of_the_ci_phase_are_read_and_written_through_the_board() {
        let folder = Folder::new("ci-board");
        let app = app(&folder);
        sql(&app, CARDS.into()).await;
        let host = host(&app);
        let h = &*host;

        let card = Board::get(h, "t1", Some("p")).await.unwrap().expect("the card");
        assert_eq!((card.task.id(), card.task.status()), ("t1", "review"));
        assert!(Board::get(h, "nope", None).await.unwrap().is_none());

        Board::add_comment(h, ci::NewComment::service("t1", "Fase CI: first").replacing(&["Fase CI:"])).await.unwrap();
        Board::add_comment(h, ci::NewComment::service("t1", "Fase CI: second").replacing(&["Fase CI:"])).await.unwrap();
        assert_eq!(column(&app, "SELECT group_concat(content) FROM task_comments WHERE task_id = 't1'").as_deref(), Some("Fase CI: second"));
        assert_eq!(Board::get(h, "t1", None).await.unwrap().unwrap().comments[0]["content"], "Fase CI: second");

        let intent = Board::set_land_intent(h, "t1", Some("human"), true).await.unwrap();
        assert_eq!((intent.text("landIntent"), intent.text("stage")), (Some("human"), Some("ci")));
        assert_eq!(column(&app, "SELECT land_intent_commit FROM tasks WHERE id = 't1'").as_deref(), Some("abc1234567"));
        assert_eq!(column(&app, "SELECT title FROM activity_log WHERE category = 'landing-path' AND entity_id = 't1'").as_deref(), Some("entered"));
        // A person's decision is not downgraded.
        assert_eq!(Board::set_land_intent(h, "t1", Some("auto"), false).await.unwrap().text("landIntent"), Some("human"));
        Board::leave_ci_stage(h, "t1").await.unwrap();
        assert_eq!(column(&app, "SELECT stage FROM tasks WHERE id = 't1'"), None);
        cp::BounceDesk::clear_land_intent(h, "t1").unwrap();
        assert_eq!(column(&app, "SELECT land_intent FROM tasks WHERE id = 't1'"), None);
        LandingPath::record(h, "t1", "ci_green").await;
        assert_eq!(column(&app, "SELECT count(*) || '' FROM activity_log WHERE title = 'ci_green'").as_deref(), Some("1"));
        Lands::mark_land_pending(h, "t1").await;
        assert_eq!(column(&app, "SELECT landing_state FROM tasks WHERE id = 't1'").as_deref(), Some("unlanded"));

        Board::set_wait(h, "t1", "red on main: unit", "2026-01-01T00:00:00.000Z").await.unwrap();
        assert_eq!(column(&app, "SELECT wait_reason FROM tasks WHERE id = 't1'").as_deref(), Some("red on main: unit"));
        Board::clear_wait_and_checks(h, "t1").await.unwrap();
        assert_eq!(column(&app, "SELECT wait_reason || checks_state FROM tasks WHERE id = 't1'"), None);
        Board::write_ci_after(h, "t1", Some("{}")).await.unwrap();
        assert_eq!(column(&app, "SELECT ci_after FROM tasks WHERE id = 't1'").as_deref(), Some("{}"));

        let update = ci::TaskUpdate {
            task_id: "t1".into(),
            actor: "human".into(),
            by: "system".into(),
            project_id: Some("p".into()),
            patch: ci::TaskPatch { human_ask: Some("Which way?".into()), ..Default::default() },
            status_reason: None,
        };
        assert_eq!(Board::update(h, update).await.unwrap().text("humanAsk"), Some("Which way?"));
        assert!(!Board::settings(h, "p").await.unwrap().review_checks.iter().any(|c| c.cmd.is_empty()));
        Board::rules(h, "p").await.unwrap();

        let task = ci::NewTask {
            fingerprint: "main-ci:p".into(),
            project_id: "p".into(),
            text: "main is red".into(),
            status: "todo".into(),
            created_by: "cron:main-ci".into(),
            idempotency_key: "k".into(),
            model: "auto".into(),
            description: "the log".into(),
            bar: "main is green".into(),
        };
        let made = Board::create(h, task).await.unwrap();
        assert_eq!(made.status(), "todo");
        assert!(Board::merged_into_twin(h, "p", "main is red", "again", "cron:main-ci", "main-ci:p").await.unwrap());
        assert!(!Board::merged_into_twin(h, "p", "another thing", "", "cron:main-ci", "other").await.unwrap());

        let done = Board::review_decision(h, "t2", "approve", None, "p").await.unwrap();
        assert_eq!(done.status(), "done");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_lights_the_questions_and_the_notes_of_a_card_are_written() {
        let folder = Folder::new("lights");
        let app = app(&folder);
        sql(&app, CARDS.into()).await;
        let host = host(&app);
        let h = &*host;

        assert_eq!(cp::ChecksLights::clear_stale(h, &|id| id == "t1").unwrap(), ["t2"]);
        assert_eq!(column(&app, "SELECT checks_state FROM tasks WHERE id = 't1'").as_deref(), Some("running"));
        assert_eq!(column(&app, "SELECT checks_state FROM tasks WHERE id = 't2'"), None);
        cp::ChecksLights::announce(h, "t2");

        ReviewDesk::ask_person(h, "t1", "p", "Read the last line.").unwrap();
        assert_eq!(column(&app, "SELECT human_ask FROM tasks WHERE id = 't1'").as_deref(), Some("Read the last line."));
        cp::BounceDesk::add_service_comment(h, "t2", "held").unwrap();
        assert_eq!(column(&app, "SELECT content FROM task_comments WHERE task_id = 't2'").as_deref(), Some("held"));

        // Once per pair of commits.
        Rounds::note_stale_checks(h, "t1", Some("old"), "new").await;
        Rounds::note_stale_checks(h, "t1", Some("old"), "new").await;
        assert_eq!(column(&app, "SELECT count(*) || '' FROM task_comments WHERE task_id = 't1'").as_deref(), Some("1"));

        TaskCards::review_note(h, "t2", "two previews alike").unwrap();
        TaskCards::review_note(h, "t2", "two previews alike").unwrap();
        assert_eq!(column(&app, "SELECT count(*) || '' FROM task_comments WHERE task_id = 't2' AND kind = 'review-note'").as_deref(), Some("1"));
        TaskCards::set_sheet_preview(h, "t2", "/d/media/task-sheets/t2.svg").unwrap();
        assert_eq!(column(&app, "SELECT preview_image FROM tasks WHERE id = 't2'").as_deref(), Some("/d/media/task-sheets/t2.svg"));
        // A sheet is the server's own drawing: it is not retired.
        PreviewHost::retire_preview(h, "t2", "blank").await.unwrap();
        assert_eq!(column(&app, "SELECT preview_image FROM tasks WHERE id = 't2'").as_deref(), Some("/d/media/task-sheets/t2.svg"));

        sql(&app, "UPDATE tasks SET status = 'in_progress' WHERE id = 't1';".into()).await;
        PreviewHost::set_output_url(h, "t1", Some("http://127.0.0.1:4000/")).await.unwrap();
        assert_eq!(column(&app, "SELECT output_url FROM tasks WHERE id = 't1'").as_deref(), Some("http://127.0.0.1:4000/"));
        PreviewHost::set_preview_image(h, "t1", "/m/shot.png").await.unwrap();
        assert_eq!(column(&app, "SELECT preview_image FROM tasks WHERE id = 't1'").as_deref(), Some("/m/shot.png"));
        PreviewHost::retire_preview(h, "t1", "blank").await.unwrap();
        assert_eq!(column(&app, "SELECT preview_image FROM tasks WHERE id = 't1'"), None);
        assert_eq!(column(&app, "SELECT preview_retired_reason FROM tasks WHERE id = 't1'").as_deref(), Some("blank"));
        TaskCards::set_promoted_preview(h, "t1", "/m/better.png").unwrap();
        assert_eq!(column(&app, "SELECT preview_retired_reason FROM tasks WHERE id = 't1'"), None);
        let note = preview_api::ReviewNote { content: "Preview: none".into(), media: Vec::new(), kind: preview_api::NoteKind::ReviewNote, replaces: &[] };
        PreviewHost::add_review_note(h, "t1", note).await.unwrap();
        assert_eq!(column(&app, "SELECT author FROM task_comments WHERE content = 'Preview: none'").as_deref(), Some("verifier"));
        ChannelBridge::link_card_topic(h, "t1", "c1").await.unwrap();
        ChannelBridge::link_card_topic(h, "t1", "c2").await.unwrap();
        assert_eq!(column(&app, "SELECT channel_topic_id FROM tasks WHERE id = 't1'").as_deref(), Some("c1"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_boot_pass_switches_off_the_lights_of_a_dead_process() {
        let folder = Folder::new("boot-lights");
        let app = app(&folder);
        sql(&app, CARDS.into()).await;
        start(&app);
        assert_eq!(column(&app, "SELECT count(*) || '' FROM tasks WHERE checks_state IS NULL").as_deref(), Some("2"));
    }

    #[tokio::test]
    async fn the_reads_and_the_retry_records_reach_the_database() {
        let folder = Folder::new("database");
        let app = app(&folder);
        sql(
            &app,
            "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at, archived) VALUES ('c1','a','a','s1','x','x',0), ('c2','b','b','s2','x','x',1);
             INSERT INTO tasks (id, project_id, text, created_at, updated_at, delivery_branch) VALUES ('t1','p','x','x','x','topics/a');"
                .into(),
        )
        .await;
        let host = host(&app);
        assert!(Chats::is_open(&*host, "s1").await);
        assert!(!Chats::is_open(&*host, "s2").await);
        assert!(!Chats::is_open(&*host, "gone").await);
        assert_eq!(ReviewDesk::task(&*host, "t1").unwrap().delivery_branch.as_deref(), Some("topics/a"));
        assert!(ReviewDesk::task(&*host, "nope").is_none());

        // Written from a synchronous method on a single-threaded runtime.
        let record = cp::RemeasureRecord { commit: "abc".into(), at: 5, tries: 2 };
        ReviewDesk::set_remeasure(&*host, "t1", &record).unwrap();
        assert_eq!(ReviewDesk::remeasure(&*host, "t1").unwrap(), Some(record));
        RerunStore::set(&*host, "t1", ci::RerunRecord { commit: "def".into(), at: 7, tries: 1 }).await;
        assert_eq!(RerunStore::get(&*host, "t1").await, Some(ci::RerunRecord { commit: "def".into(), at: 7, tries: 1 }));
        assert_eq!(BounceDesk::owner_name(&*host), "owner");
    }

    #[tokio::test]
    async fn the_worktree_of_a_card_is_the_one_of_its_chat_then_of_its_last_attempt() {
        let folder = Folder::new("worktree-of");
        let app = app(&folder);
        sql(
            &app,
            "INSERT INTO worktrees (id, project_id, name, branch_name, mode, abs_path, status, created_at, updated_at)
               VALUES ('w1','p','one','topics/one','branch','/w/one','ready','x','x'), ('w2','p','two','topics/two','branch','/w/two','ready','x','x');
             INSERT INTO topics (id, name, slug, session_key, created_at, updated_at, worktree_id) VALUES ('c1','a','a','s1','x','x','w1');
             INSERT INTO tasks (id, project_id, text, created_at, updated_at, assigned_topic_id) VALUES ('t1','p','x','x','x','c1');
             INSERT INTO task_attempts (id, task_id, idx, worktree_id, state, created_at) VALUES ('a1','t1',0,'w2','done','x');"
                .into(),
        )
        .await;
        let host = host(&app);
        let of = |id: &'static str| {
            let host = host.clone();
            async move { PreviewHost::worktree_of(&*host, id).await.unwrap().map(|w| w.id) }
        };
        assert_eq!(of("t1").await.as_deref(), Some("w1"));
        sql(&app, "UPDATE tasks SET assigned_topic_id = NULL WHERE id = 't1';".into()).await;
        assert_eq!(of("t1").await.as_deref(), Some("w2"));
        // Its round runs elsewhere: the local attempt is an old one.
        sql(&app, "UPDATE tasks SET machine_id = 'another-machine' WHERE id = 't1';".into()).await;
        assert_eq!(of("t1").await, None);
        assert_eq!(PreviewHost::worktree_of_topic(&*host, "c1").await.unwrap().map(|w| w.id).as_deref(), Some("w1"));
    }

    #[tokio::test]
    async fn git_runs_on_the_repository_and_slot_lines_are_cut_on_bytes() {
        let folder = Folder::new("git");
        let app = app(&folder);
        let host = host(&app);
        let repo = folder.0.join("repo");
        repository(&repo);
        let out = Git::run(&*host, &repo.to_string_lossy(), &["log", "--format=%s"], 30_000, &[]).await;
        assert_eq!((out.code, out.stdout.trim()), (0, "one"));
        unsaved_work_is_there(&repo);

        let text = "è [slot] acquired x: 3 s in the queue (run ab12)\nrest è";
        let (run, end) = SlotLines::parse_slot_run(&*host, text).unwrap();
        assert_eq!((run.as_str(), &text[end..]), ("ab12", "\nrest è"));
        assert_eq!(SlotLines::parse_slot_acquired(&*host, text), Some(3000));
    }

    #[tokio::test]
    async fn a_preview_server_is_started_answered_and_killed() {
        let folder = Folder::new("server");
        let app = app(&folder);
        let host = host(&app);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut asked = [0u8; 1024];
                let n = socket.read(&mut asked).await.unwrap_or(0);
                let first = String::from_utf8_lossy(&asked[..n]).into_owned();
                let answer = if first.starts_with("GET / ") {
                    "HTTP/1.0 302 Found\r\nLocation: /page\r\n\r\n"
                } else {
                    "HTTP/1.0 200 OK\r\nContent-Type: text/html\r\n\r\nhello"
                };
                let _ = socket.write_all(answer.as_bytes()).await;
            }
        });
        let url = format!("http://127.0.0.1:{port}/");
        assert!(PreviewHost::probe(&*host, &url).await.unwrap());
        let page = PreviewHost::fetch_page(&*host, &url).await.unwrap();
        assert_eq!((page.status, page.body.as_str()), (200, "hello"));
        assert!(!PreviewHost::probe(&*host, "http://127.0.0.1:1/").await.unwrap());

        let cwd = folder.0.to_string_lossy().into_owned();
        let argv = |script: &str| vec!["sh".to_string(), "-c".to_string(), script.to_string()];
        let env = BTreeMap::from([("PORT".to_string(), "1234".to_string())]);
        let ok = PreviewHost::run_step(&*host, &argv("echo port $PORT"), &cwd, &env, 10_000, None).await.unwrap();
        assert!(ok.ok && ok.tail.contains("port 1234"), "{ok:?}");
        let late = PreviewHost::run_step(&*host, &argv("sleep 30"), &cwd, &env, 200, None).await.unwrap();
        assert!(!late.ok);
        let server = PreviewHost::spawn(&*host, &argv("sleep 30"), &cwd, &env).unwrap();
        assert!(server.alive());
        server.kill().unwrap();
        assert!(!server.alive());
    }

    /// A server of `python3` listening from inside `cwd`.
    async fn listening_from(host: &ReviewHost, cwd: &Path) -> (Server, u16) {
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let argv: Vec<String> = ["python3", "-I", "-m", "http.server", "--bind", "127.0.0.1", &port.to_string()].iter().map(|a| a.to_string()).collect();
        let server = start_child(&argv, &cwd.to_string_lossy(), &BTreeMap::new()).unwrap();
        for _ in 0..200 {
            if PreviewHost::probe(host, &format!("http://127.0.0.1:{port}/")).await.unwrap() {
                return (server, port);
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the listener never answered: {}", server.tail.text());
    }

    #[tokio::test]
    async fn the_orphan_sweep_closes_nothing_it_cannot_tell_from_a_claimed_server() {
        let folder = Folder::new("sweep");
        let app = app(&folder);
        let host = host(&app);
        let repo = folder.0.join("repo");
        repository(&repo);
        sql(
            &app,
            format!(
                "INSERT INTO worktrees (id, project_id, name, branch_name, mode, abs_path, status, created_at, updated_at)
                 VALUES ('w1','p','one','topics/one','branch','{}','ready','x','x');",
                repo.display()
            ),
        )
        .await;
        let (server, port) = listening_from(&host, &repo).await;
        let pid = server.pid().unwrap();
        let sweeper = preview_api::PreviewManager::new(
            (*host).clone(),
            preview_api::PreviewConfig { media_dir: folder.0.to_string_lossy().into_owned(), port_range: Some((port, port)), ..Default::default() },
        );

        // No Processes registry: not armed, and a sweep asked by hand does nothing.
        assert!(arm_orphan_sweep(&app, Duration::ZERO).is_none());
        assert!(sweeper.sweep_orphans().await.is_empty());
        assert!(server.alive());

        // Claimed by the panel: left alone.
        let claims = Arc::new(Mutex::new(vec![pid]));
        let shared = claims.clone();
        app.services.put(Arc::new(ClaimedPids(Arc::new(move || lock(&shared).clone()))));
        assert!(sweeper.sweep_orphans().await.is_empty());
        assert!(server.alive());

        // Nobody's: an orphan of a known worktree is closed, its files stay.
        lock(&claims).clear();
        assert_eq!(sweeper.sweep_orphans().await, [port]);
        for _ in 0..200 {
            if !server.alive() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(!server.alive());
        unsaved_work_is_there(&repo);
        assert!(arm_orphan_sweep(&app, Duration::from_secs(3600)).map(|task| task.abort()).is_some());
    }

    #[test]
    fn lanes_and_the_cap_of_chat_previews_read_as_in_bun() {
        assert_eq!((checks_lanes(None, 8), checks_lanes(None, 12), checks_lanes(Some("3.7"), 1), checks_lanes(Some("0"), 16)), (1, 2, 3, 2));
        assert_eq!((chat_preview_cap(None), chat_preview_cap(Some("5")), chat_preview_cap(Some("x"))), (2, 5, 2));
    }
}
