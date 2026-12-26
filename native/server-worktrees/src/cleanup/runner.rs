//! `server/services/worktree-gc-runner.ts`: the wiring of the collector to the
//! rest of the server. The decisions stay in `decide.rs` and `sweep.rs`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

use serde::Serialize;
use topics_server_core::Db;
use topics_server_core::js;

use super::decide::*;
use super::disk::{canonical_text, exists, inside, process_env, DAY_MS, HOUR_MS};
use super::gate::{CleanupGate, CleanupRoad, GateOptions};
use super::saved::CleanupFolder;
use super::gc_mode::GcMode;
use super::head_status::{head_is_on_branch, head_status_of_checkout};
use super::holders::{Seen, LIVE_SESSION_REASON};
use super::notice::{abandon_notice_from_repo, Delivery, TaskFate};
use super::passes::*;
use super::pin::*;
use super::residue::commit_worktree_residue;
use super::root_gc::{RootAction, RootClass, RootPlanEntry, RootVerdict};
use super::root_pass::*;
use super::salvage::{only_in_folder, salvage_refused};
use super::slim::*;
use super::sweep::{sweep_worktrees, SweepSummary};
use crate::ports::NoteKind;
use crate::branches::{branch_status_from_repo, BranchStatus, LeftoverBranch, LeftoverDeps, LeftoverMode, LeftoverRepo, LeftoverSweep, MergedBranchReader, difference_note};
use crate::lifecycle::{plan_over_cap, CapRow};
use crate::ports::*;

pub const GC_INTERVAL: Duration = Duration::from_secs(30 * 60);
/// The dispatch settles before the first pass judges who is alive.
pub const GC_BOOT_DELAY: Duration = Duration::from_secs(120);
/// A sub-agent that ended can still be resumed for this long.
const SUBAGENT_GRACE_MS: i64 = DAY_MS;
const PENDING_GRACE_MS: i64 = 10 * 60_000;
const MAX_FAILED_PASSES: u32 = 3;
const FAILED_PASS_REST_MS: i64 = 6 * HOUR_MS;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// One run at a time: who asks while it runs waits for that answer.
pub(super) struct Flight<T> {
    /// Runs finished, whether one is running, and the last answer.
    state: Mutex<(u64, bool, Option<T>)>,
    landed: Condvar,
}

impl<T: Clone> Flight<T> {
    pub(super) fn new() -> Self {
        Flight { state: Mutex::new((0, false, None)), landed: Condvar::new() }
    }

    pub(super) fn run(&self, work: impl FnOnce() -> T) -> Option<T> {
        let mut state = lock(&self.state);
        if state.1 {
            let mine = state.0;
            while state.0 == mine {
                state = self.landed.wait(state).unwrap_or_else(|poisoned| poisoned.into_inner());
            }
            return state.2.clone();
        }
        state.1 = true;
        state.2 = None;
        drop(state);
        // Also when `work` panics, or nobody could ever run again.
        struct Land<'a, T>(&'a Flight<T>);
        impl<T> Drop for Land<'_, T> {
            fn drop(&mut self) {
                let mut state = lock(&self.0.state);
                state.0 += 1;
                state.1 = false;
                self.0.landed.notify_all();
            }
        }
        let _land = Land(self);
        let answer = work();
        lock(&self.state).2 = Some(answer.clone());
        Some(answer)
    }

    pub(super) fn is_running(&self) -> bool {
        lock(&self.state).1
    }
}

/// `createBurstReads`: the lists a run of "is somebody inside?" shares.
struct BurstReads {
    subagent_cwds: Vec<String>,
    live_cwds: Vec<String>,
    /// Row id by path as stored, then by canonical path; the first row wins.
    exact: HashMap<String, String>,
    canonical: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GcRunSummary {
    #[serde(flatten)]
    pub sweep: SweepSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root: Option<RootPassResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub foreign_removed: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capped: Option<usize>,
    /// The pass only worked out the plan: nothing was removed.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub list_only: bool,
    /// Branches with no worktree whose merged pull request holds them: deleted,
    /// or in a list-only pass the ones that would be.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub leftover_branches: Option<Vec<String>>,
}

pub struct GcRunner {
    host: Arc<dyn RunnerPorts>,
    ports: Arc<dyn WorktreePorts>,
    db: Db,
    gate: CleanupGate,
    clock: fn() -> i64,
    slim_skip: Skip,
    /// Canonical paths whose lock is not ours, as the last look at the root found them.
    locked_by_others: Mutex<HashSet<String>>,
    /// Who was where at the last read.
    holders: Mutex<Seen>,
    /// Failed removals in a row and when the last was.
    failed: Mutex<HashMap<String, (u32, i64)>>,
    pass: Flight<Option<GcRunSummary>>,
    cap: Flight<usize>,
    merged: MergedBranchReader,
    leftover: LeftoverSweep,
}

impl GcRunner {
    pub fn new(host: Arc<dyn RunnerPorts>, ports: Arc<dyn WorktreePorts>, db: Db) -> Self {
        Self::with_clock(host, ports, db, js::now_ms)
    }

    pub fn with_clock(host: Arc<dyn RunnerPorts>, ports: Arc<dyn WorktreePorts>, db: Db, clock: fn() -> i64) -> Self {
        let (read_host, mode_host, held_host) = (host.clone(), host.clone(), host.clone());
        let own = ports.clone();
        let gate = CleanupGate::new(GateOptions {
            road: CleanupRoad::Gc,
            mode: Box::new(move || mode_of(&mode_host.settings())),
            held: Box::new(move || held_host.settings().held),
            db: Some(db.clone()),
            trash: host.trash(),
            read_processes: Box::new(move || read_host.read_open_paths()),
            own_ignored: Box::new(move |path, repo| own.own_ignored(path, Some(repo))),
            clock,
            report_dir: host.report_dir(),
        });
        GcRunner {
            host,
            ports,
            db,
            gate,
            clock,
            slim_skip: parse_slim_skip(process_env("TOPICS_WORKTREE_SLIM_SKIP").as_deref()),
            locked_by_others: Mutex::default(),
            holders: Mutex::default(),
            failed: Mutex::default(),
            pass: Flight::new(),
            cap: Flight::new(),
            merged: MergedBranchReader::default(),
            leftover: LeftoverSweep::default(),
        }
    }

    /// One pass; `None` when it failed. A pass already running is shared.
    pub fn run_worktree_gc(&self) -> Option<GcRunSummary> {
        self.pass.run(|| self.sweep_once().map_err(|error| self.host.warn(&format!("[worktree-gc] sweep failed: {error}"))).ok()).flatten()
    }

    /// Frees what is over the cap, of one project or of all. Answers how many went.
    pub fn enforce_cap(&self, project_id: Option<&str>) -> usize {
        if self.host.settings().list_only {
            return 0;
        }
        let pass = || self.cap_pass(project_id).unwrap_or_else(|error| {
            self.host.warn(&format!("[worktree-gc] cap pass failed: {error}"));
            0
        });
        self.cap.run(pass).unwrap_or(0)
    }

    /// What a pass would do, folder by folder; nothing is written.
    pub fn plan_worktree_gc(&self, weigh: bool) -> Option<GcPlan> {
        self.preview(weigh).map_err(|error| self.host.warn(&format!("[worktree-gc] preview failed: {error}"))).ok()
    }

    /// Is a session, a process or a chat in this folder?
    pub fn is_busy_inside(&self, path: &str) -> bool {
        self.busy_with(&self.burst_reads(true), path)
    }

    /// `is_busy_inside`, or any other process of the machine works there, read
    /// now: what a person moving a folder by hand is asked. Windows cannot say and
    /// refuses by itself to move a folder somebody is in.
    pub fn is_held_inside(&self, path: &str) -> bool {
        if self.is_busy_inside(path) {
            return true;
        }
        self.refresh_holders();
        lock(&self.holders).process_inside(path).unwrap_or(!cfg!(windows))
    }

    pub fn is_task_active(&self, worktree_id: &str) -> Result<bool, String> {
        Ok(self.ports.task_of(worktree_id)?.is_some_and(|t| !t.archived && t.status != TaskStatus::Done))
    }

    /// Slims the worktree of a task nobody is working on.
    pub fn slim_worktree_of_task(&self, task_id: &str) {
        let Some(wt) = self.host.checkout_of_task(task_id).filter(|wt| exists(&wt.abs_path)) else { return };
        if self.host.is_in_flight(task_id) || self.host.previews().iter().any(|t| t == task_id) || self.process_runs_in(&wt.abs_path) {
            return;
        }
        let done = self.slim(&wt.abs_path);
        if !done.removed.is_empty() {
            let names: Vec<String> = done.removed.iter().map(|r| format!("{} ({})", r.rel_path, format_mb(r.bytes))).collect();
            self.host.log(&format!("[worktree-slim] {}: {} liberati — {}", wt.name, format_mb(done.bytes), names.join(", "))); // allow-emdash: log line kept identical to Bun
        }
        for error in done.errors {
            self.host.warn(&format!("[worktree-slim] {}: {} non rimosso — {}", wt.name, error.rel_path, error.message)); // allow-emdash: log line kept identical to Bun
        }
    }

    // ---- facts ----

    fn slim(&self, path: &str) -> SlimResult {
        slim_worktree(&*self.ports, Path::new(path), &self.slim_skip, &SlimOptions::default())
    }

    fn repo_of(&self, project_id: &str) -> Option<PathBuf> {
        self.host.projects().into_iter().find(|p| p.id == project_id).map(|p| p.path).filter(|p| !p.is_empty()).map(PathBuf::from)
    }

    fn rows(&self) -> Result<Vec<StoredRow>, String> {
        let kept = |row: &StoredRow| row.archived_checkout_ref.as_deref().unwrap_or("").is_empty();
        Ok(self.host.rows()?.into_iter().filter(kept).collect())
    }

    /// With no known root everything is ours, as before roots were configurable.
    fn is_ours(&self, path: &str) -> bool {
        self.host.roots().is_none_or(|roots| roots.all().iter().any(|root| inside(path, root)))
    }

    fn process_runs_in(&self, path: &str) -> bool {
        self.host.owned_scripts().iter().any(|s| s.pid > 0 && !s.project_path.is_empty() && inside(&s.project_path, path))
    }

    /// A preview or a process of Topics, for which the folder must not change.
    fn something_runs_inside(&self, id: &str, path: &str) -> bool {
        self.host.previews().iter().any(|task| self.host.checkout_of_task(task).is_some_and(|wt| wt.id == id)) || self.process_runs_in(path)
    }

    /// `with_rows`: also which row sits at each path, one real path per row.
    fn burst_reads(&self, with_rows: bool) -> BurstReads {
        let since = js::iso_time(js::now_ms() - SUBAGENT_GRACE_MS);
        // The table is absent on old hosts: nothing to protect there.
        let subagent_cwds = self
            .db
            .read_blocking(|c| {
                c.prepare("SELECT cwd FROM subagents WHERE state = 'running' OR ended_at IS NULL OR ended_at > ?")?
                    .query_map([&since], |r| r.get::<_, Option<String>>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()
            })
            .unwrap_or_default();
        let mut reads = BurstReads {
            subagent_cwds: subagent_cwds.into_iter().flatten().filter(|c| !c.is_empty()).collect(),
            live_cwds: self.host.live_cwds().into_iter().filter(|c| !c.is_empty()).collect(),
            exact: HashMap::new(),
            canonical: HashMap::new(),
        };
        let rows = if with_rows { self.host.rows().unwrap_or_default() } else { Vec::new() };
        for row in rows {
            reads.canonical.entry(canonical_text(&row.abs_path)).or_insert_with(|| row.id.clone());
            reads.exact.entry(row.abs_path).or_insert(row.id);
        }
        reads
    }

    fn busy_with(&self, reads: &BurstReads, path: &str) -> bool {
        let canonical = canonical_text(path);
        let row = reads.exact.get(path).or_else(|| reads.canonical.get(&canonical));
        self.busy(reads, path, &canonical, row.map(String::as_str))
    }

    fn busy(&self, reads: &BurstReads, path: &str, canonical: &str, row_id: Option<&str>) -> bool {
        let cwds = || reads.subagent_cwds.iter().chain(&reads.live_cwds);
        cwds().any(|cwd| inside(cwd, path) || inside(cwd, canonical))
            || self.process_runs_in(path)
            || row_id.is_some_and(|id| self.chat_on_row(id))
            || self.host.external_active(path)
    }

    fn busy_row(&self, id: &str, path: &str) -> bool {
        self.busy(&self.burst_reads(false), path, &canonical_text(path), Some(id))
    }

    fn refresh_holders(&self) {
        let read = Seen::read(&self.db, self.host.read_processes());
        *lock(&self.holders) = read;
    }

    /// Busy, or seen by the last read: a reason to keep the folder.
    fn seen(&self, reads: &BurstReads, path: &str, row_id: Option<&str>) -> Option<String> {
        if self.busy(reads, path, &canonical_text(path), row_id) {
            return Some(LIVE_SESSION_REASON.into());
        }
        lock(&self.holders).seen(path, row_id)
    }

    fn row_at<'r>(reads: &'r BurstReads, path: &str) -> Option<&'r str> {
        reads.exact.get(path).or_else(|| reads.canonical.get(&canonical_text(path))).map(String::as_str)
    }

    /// `seen`, or why the last read cannot say that nobody is there.
    fn held(&self, path: &str, row_id: Option<&str>) -> Option<String> {
        self.seen(&self.burst_reads(row_id.is_none()), path, row_id).or_else(|| lock(&self.holders).blind())
    }

    /// `held`, and when it says nobody a NEW read: asked right before a removal.
    fn held_now(&self, path: &str, row_id: Option<&str>) -> Option<String> {
        self.held(path, row_id).or_else(|| {
            self.refresh_holders();
            self.held(path, row_id)
        })
    }

    fn gate_folder(&self, id: &str) -> Option<CleanupFolder> {
        let row = self.host.rows().ok()?.into_iter().find(|w| w.id == id)?;
        let repo = self.repo_of(&row.project_id)?;
        Some(CleanupFolder { id: Some(row.id), path: row.abs_path, repo: repo.to_string_lossy().into_owned(), branch: row.branch_name })
    }

    fn ask_gate(&self, id: &str, preview: bool) -> Option<String> {
        match self.gate_folder(id) {
            Some(folder) => self.gate.unsaved(&folder, preview),
            None => (preview || self.gate.saved_only()).then(|| "progetto sconosciuto".to_owned()),
        }
    }

    fn held_or_unsaved(&self, id: &str, path: &str) -> Option<String> {
        self.held_now(path, Some(id)).or_else(|| self.ask_gate(id, false))
    }

    /// The preview's stand-in for the question the real pass asks again.
    fn held_as_read(&self, id: &str, path: &str) -> Option<String> {
        self.held(path, Some(id))
            .or_else(|| salvage_refused(id))
            .or_else(|| self.host.settings().saved_only.then(|| self.ask_gate(id, true)).flatten())
    }

    /// Every removal of the collector: the manager asks again inside its queue,
    /// where a removal can wait behind an install.
    fn remove_row(&self, id: &str, delete_branch: bool, include_foreign: bool) -> Result<bool, String> {
        let path = self.host.rows()?.into_iter().find(|w| w.id == id).map(|w| w.abs_path);
        let held = || path.as_deref().and_then(|p| self.held_or_unsaved(id, p));
        // The gate takes the folder itself, after one last look at its files.
        let folder = self.gate_folder(id);
        let take = folder.as_ref().map(|folder| move || self.gate.remove(folder));
        // `saved` never takes the branch along: it is what the folder is put back from.
        let delete_branch = delete_branch && !self.gate.saved_only();
        self.host.delete_worktree(id, delete_branch, include_foreign, &held, take.as_ref().map(|t| t as &dyn Fn() -> Option<String>))
    }

    /// What only the folder has, ignored files included.
    fn kept_by_content(&self, project_id: &str, path: &str) -> Option<String> {
        let repo = self.repo_of(project_id);
        only_in_folder(Path::new(path), || self.ports.own_ignored(Path::new(path), repo.as_deref()).reason())
    }

    fn chat_on_row(&self, row_id: &str) -> bool {
        let topics = self.db.read_blocking(|c| {
            c.prepare("SELECT id FROM topics WHERE worktree_id = ?")?.query_map([row_id], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()
        });
        topics.unwrap_or_default().iter().any(|id| self.host.chat_active(&topic_session_key(id)))
    }

    /// A row that failed too often in a row rests for some hours.
    fn is_resting(&self, id: &str) -> bool {
        let mut failed = lock(&self.failed);
        match failed.get(id) {
            Some((n, last)) if *n >= MAX_FAILED_PASSES => {
                if (self.clock)() - last < FAILED_PASS_REST_MS {
                    return true;
                }
                failed.remove(id);
                false
            }
            _ => false,
        }
    }

    fn track(&self, id: &str, done: Result<bool, String>) -> Result<bool, String> {
        let mut failed = lock(&self.failed);
        if done == Ok(true) {
            failed.remove(id);
            return done;
        }
        let entry = failed.entry(id.to_owned()).or_insert((0, 0));
        *entry = (entry.0 + 1, (self.clock)());
        if entry.0 == MAX_FAILED_PASSES {
            self.host.warn(&format!("[worktree-gc] {id}: {MAX_FAILED_PASSES} passes failed in a row, left alone for {} h", FAILED_PASS_REST_MS / HOUR_MS));
        }
        done
    }

    /// The rows to judge. A `pending` row left behind by a cut creation is repaired
    /// when its folder and its branch are there.
    fn population(&self, repair: bool) -> Result<Vec<GcWorktree>, String> {
        let now = js::now_ms();
        let mut out = Vec::new();
        for row in self.rows()? {
            if self.is_resting(&row.id) {
                continue;
            }
            let younger_than = |limit: i64| row.created_at_ms.is_some_and(|born| now - born < limit);
            match row.status.as_deref() {
                Some("error") if younger_than(MIN_REMOVAL_AGE_MS) => continue,
                Some("pending") if self.host.is_materialising(&row.id) || younger_than(PENDING_GRACE_MS) => continue,
                Some("pending") => self.judge_pending(&row, repair),
                _ => {}
            }
            out.push(row.as_gc());
        }
        Ok(out)
    }

    fn judge_pending(&self, row: &StoredRow, repair: bool) {
        let present = exists(&row.abs_path);
        let branch = match (row.mode, self.repo_of(&row.project_id), row.branch_name.as_deref()) {
            (Mode::Reuse | Mode::Detached, ..) => BranchState::Merged,
            (Mode::Branch, Some(repo), Some(name)) if !name.is_empty() => state_of(branch_status_from_repo(&repo, Some(name), "main")),
            _ => BranchState::Gone,
        };
        let name = row.branch_name.as_deref().unwrap_or(&row.id);
        if present && branch != BranchState::Gone && repair {
            match self.host.repair_row(&row.id) {
                Ok(()) => self.host.log(&format!("[worktree-gc] riga pending riparata: {name} torna ready (cartella e ramo presenti)")),
                Err(error) => self.host.warn(&format!("[worktree-gc] riparazione della riga pending fallita: {error}")),
            }
            return;
        }
        let folder = if present { "presente" } else { "assente" };
        let branch = match branch {
            BranchState::Gone => "gone",
            BranchState::Merged => "merged",
            BranchState::Unmerged => "unmerged",
        };
        self.host.log(&format!("[worktree-gc] riga pending stantia {name}: cartella {folder}, ramo {branch}; la passata la giudica"));
    }

    // ---- acts ----

    /// Pins what the folder and its branch hold, named after the task or
    /// `wt-<id>`. False: the checkout stays.
    fn pin_row(&self, wt: &GcWorktree) -> Result<bool, String> {
        let Some(repo) = self.repo_of(&wt.project_id).filter(|_| wt.mode == Mode::Branch) else { return Ok(true) };
        let name = self.ports.task_of(&wt.id)?.map_or_else(|| format!("wt-{}", wt.id), |t| t.task_id);
        Ok(pin_before_free(&*self.ports, wt, &repo, &name))
    }

    fn teardown_preview_of(&self, worktree_id: &str) {
        let task = self.db.read_blocking(|c| {
            let topic: String = c.query_row("SELECT id FROM topics WHERE worktree_id = ? LIMIT 1", [worktree_id], |r| r.get(0))?;
            c.query_row("SELECT id FROM tasks WHERE assigned_topic_id = ? LIMIT 1", [topic], |r| r.get::<_, String>(0))
        });
        if let Ok(task) = task {
            let _ = self.host.teardown_preview(&task);
        }
    }

    /// The task first, then the folder: a resume that finds the folder gone falls
    /// back to the person's own repository.
    fn release_then_free(&self, task_id: &str, wt: &GcWorktree, how: Release, notice: &str) -> Result<bool, String> {
        if let Err(error) = self.host.release_task(task_id, how, notice) {
            let what = if how == Release::Park { "park del task abbandonato fallito" } else { "scioglimento del legame fallito" };
            self.host.warn(&format!("[worktree-gc] {what}: {error}"));
            return Ok(false);
        }
        self.host.announce_task(task_id);
        let _ = self.host.teardown_preview(task_id);
        self.remove_row(&wt.id, false, false)
    }

    // ---- passes ----

    fn root_pass<'a>(&'a self, settings: &GcSettings) -> RootPass<'a> {
        RootPass {
            host: &*self.host,
            live: self,
            quarantine_days: settings.quarantine_days,
            abandon_days: settings.abandon_days,
            now_ms: js::now_ms(),
            saved_only: self.gate.saved_only(),
            trash: self.host.trash(),
        }
    }

    fn sweep(&self, population: &[GcWorktree], settings: &GcSettings) -> SweepSummary {
        sweep_worktrees(&PassHost { runner: self, population, settings, preview: false }, population, js::now_ms())
    }

    fn sweep_once(&self) -> Result<GcRunSummary, String> {
        let settings = self.host.settings();
        self.gate.begin();
        if settings.list_only {
            let plan = self.preview(false)?;
            let listed = list_only_summary(&plan, &|line| self.host.log(line));
            self.gate.report(&listed.sweep.kept_reasons, &[]);
            if settings.first_round && !plan.entries.is_empty() {
                self.host.announce(&planned_to_go(&plan));
            }
            let leftover = self.leftover(LeftoverMode::List).into_iter().map(|b| b.branch).collect();
            return Ok(GcRunSummary { leftover_branches: Some(leftover), ..listed });
        }
        self.refresh_holders();
        // The disk first: register orphans, move ghosts, prune what git forgot.
        let root = self.root_pass(&settings).run()?;
        if let Some(root) = &root {
            *lock(&self.locked_by_others) = root.locked_by_others.clone();
        }
        let population = self.population(true)?;
        let sweep = self.sweep(&population, &settings);
        let foreign_removed = match settings.gc_foreign {
            GcForeign::Merged => Some(remove_merged_foreign(&self.rows()?, &mut ForeignPass { runner: self, preview: None }, js::now_ms())),
            GcForeign::Off => None,
        };
        let capped = Some(self.enforce_cap(None));
        self.gate.report(&sweep.kept_reasons, &[]);
        // Read again: a `list` written while the round ran holds here too.
        let mode = match self.gate.mode() {
            GcMode::Remove => LeftoverMode::Remove,
            GcMode::Saved => LeftoverMode::Saved,
            GcMode::List => LeftoverMode::List,
        };
        let branches = self.leftover(mode);
        // Only `remove` deletes a branch: elsewhere the pass has just logged what would go.
        let leftover_branches = (mode == LeftoverMode::Remove).then(|| branches.into_iter().map(|b| b.branch).collect());
        Ok(GcRunSummary { sweep, root, foreign_removed, capped, list_only: false, leftover_branches })
    }

    /// The pass over the branches with no worktree. A branch an open card names,
    /// or a worktree row holds, is not looked at; a database that cannot say
    /// means no pass.
    fn leftover(&self, mode: LeftoverMode) -> Vec<LeftoverBranch> {
        let cards = self.db.read_blocking(|c| {
            c.prepare("SELECT id, status, COALESCE(archived, 0), delivery_branch, prior_branch, base_branch, past_delivery_branches FROM tasks")?
                .query_map([], |r| {
                    let text = |i: usize| r.get::<_, Option<String>>(i);
                    Ok((r.get::<_, String>(0)?, text(1)?, r.get::<_, i64>(2)?, [text(3)?, text(4)?, text(5)?], text(6)?))
                })?
                .collect::<Result<Vec<_>, _>>()
        });
        let (cards, rows) = match cards.map_err(|e| e.to_string()).and_then(|cards| Ok((cards, self.host.rows()?))) {
            Ok(found) => found,
            Err(error) => {
                // The line Bun logs: SQLite's own words, without the statement.
                let said = error.trim_start_matches("database: ").split(" in SELECT").next().unwrap_or_default();
                self.host.warn(&format!("[worktree-gc] leftover branches skipped, cards unreadable:: SQLiteError: {said}"));
                return Vec::new();
            }
        };
        let mut held: HashSet<String> = rows.into_iter().filter_map(|r| r.branch_name).collect();
        let mut card_of: HashMap<String, String> = HashMap::new();
        for (id, status, archived, branches, past) in cards {
            if let Some(delivered) = branches[0].as_ref().filter(|b| !b.is_empty()) {
                card_of.insert(delivered.clone(), id);
            }
            if archived != 0 || status.as_deref() == Some("done") {
                continue;
            }
            held.extend(branches.into_iter().flatten());
            held.extend(past.iter().flat_map(|p| p.split_whitespace()).map(str::to_owned));
        }
        let mut repos: Vec<LeftoverRepo> = Vec::new();
        for project in self.host.projects() {
            let path = std::path::PathBuf::from(&project.path);
            if !project.path.is_empty() && path.exists() && !repos.iter().any(|r| r.repo_path == path) {
                repos.push(LeftoverRepo { repo_path: path, project_id: Some(project.id) });
            }
        }
        let deps = LeftoverDeps {
            index: &|repo| self.host.merged_index(repo),
            now_ms: (self.clock)(),
            log: &|line| self.host.log(line),
            on_differs: &|branch, difference| {
                let Some(task) = card_of.get(branch) else { return };
                let note = format!("⚠️ Il ramo `{branch}` resta: {}.", difference_note(difference)); // allow-italian: note on the card
                match self.host.comment(task, &note, NoteKind::ServiceOnce) {
                    Ok(()) => self.host.announce_task(task),
                    Err(error) => self.host.warn(&format!("[worktree-gc] leftover branch note failed: {error}")),
                }
            },
        };
        self.leftover.sweep(&repos, &held, mode, &deps)
    }

    fn cap_pass(&self, project_id: Option<&str>) -> Result<usize, String> {
        let settings = self.host.settings();
        let max = settings.max_per_project;
        let rows = self.rows()?;
        let counts = |row: &StoredRow| row.status.as_deref() != Some("error");
        let in_root: Vec<bool> = rows
            .iter()
            .map(|r| project_id.is_none_or(|p| p == r.project_id) && self.is_ours(&r.abs_path) && exists(&r.abs_path))
            .collect();
        let mut counted: HashMap<&str, usize> = HashMap::new();
        for (row, _) in rows.iter().zip(&in_root).filter(|(row, inside)| **inside && counts(row)) {
            *counted.entry(&row.project_id).or_default() += 1;
        }
        if counted.values().all(|n| *n <= max) {
            return Ok(0);
        }
        self.refresh_holders();
        let reads = self.burst_reads(true);
        let mut cap_rows = Vec::new();
        for (row, inside) in rows.iter().zip(&in_root) {
            let mut exempt = false;
            if *inside && counted.get(row.project_id.as_str()).is_some_and(|n| *n > max) {
                let working = self.ports.task_of(&row.id)?.is_some_and(|t| t.status == TaskStatus::InProgress || self.host.is_in_flight(&t.task_id));
                exempt = working || self.seen(&reads, &row.abs_path, Self::row_at(&reads, &row.abs_path)).is_some();
            }
            cap_rows.push(CapRow {
                id: row.id.clone(),
                project_id: row.project_id.clone(),
                created_at_ms: row.created_at_ms.unwrap_or(0),
                status: row.status.clone().unwrap_or_else(|| "ready".into()),
                in_root: *inside,
                exempt,
            });
        }
        let mut freed = 0;
        for plan in plan_over_cap(&cap_rows, max) {
            let candidates: Vec<&StoredRow> = plan.reap.iter().filter_map(|id| rows.iter().rev().find(|r| r.id == *id)).collect();
            for row in &candidates {
                if !settings.saved_only && !self.something_runs_inside(&row.id, &row.abs_path) {
                    self.slim(&row.abs_path);
                }
            }
            let mut gone = 0;
            for row in candidates {
                if gone >= plan.excess {
                    break;
                }
                let s = self.sweep(&[row.as_gc()], &settings);
                gone += s.reaped + s.freed + s.abandoned + s.unbound;
            }
            freed += gone;
        }
        Ok(freed)
    }

    fn preview(&self, weigh: bool) -> Result<GcPlan, String> {
        let settings = self.host.settings();
        self.refresh_holders();
        let scanned = self.root_pass(&settings).preview()?;
        if let Some(root) = &scanned {
            *lock(&self.locked_by_others) = root.locked_by_others.clone();
        }
        let population = self.population(false)?;
        let real = PassHost { runner: self, population: &population, settings: &settings, preview: true };
        let mut outcomes: HashMap<String, PlannedOutcome> = plan_sweep(&real, &population, js::now_ms()).into_iter().collect();
        let rows = self.rows()?;
        if settings.gc_foreign == GcForeign::Merged {
            let mut pass = ForeignPass { runner: self, preview: Some(Vec::new()) };
            remove_merged_foreign(&rows, &mut pass, js::now_ms());
            outcomes.extend(pass.preview.unwrap_or_default());
        }
        let mut id_by_path: HashMap<String, &str> = HashMap::new();
        for (id, path) in rows.iter().map(|r| (&r.id, &r.abs_path)).chain(population.iter().map(|w| (&w.id, &w.abs_path))) {
            id_by_path.insert(canonical_text(path), id);
        }
        let (base, scan_ms) = match scanned {
            Some(root) => (root.plan, root.scan_ms),
            None => (population.iter().map(tracked_entry).collect(), 0.0),
        };
        let with_outcome = |mut entry: RootPlanEntry| {
            // The root pass leaves these alone in `saved`: a folder without `.git` cannot prove it is saved.
            if settings.saved_only && matches!(entry.verdict.action, RootAction::Quarantine | RootAction::Purge) {
                entry.verdict.action = RootAction::Inventory;
                entry.verdict.reason = format!("saved only: {}", entry.verdict.reason);
                return GcPlanEntry { entry, planned: None };
            }
            let planned = id_by_path.get(&entry.abs_path).and_then(|id| outcomes.get(*id)).cloned();
            GcPlanEntry { entry, planned }
        };
        let mut entries: Vec<GcPlanEntry> = base.into_iter().map(with_outcome).collect();
        if weigh {
            let mut there: Vec<&mut GcPlanEntry> = entries.iter_mut().filter(|e| exists(&e.entry.abs_path)).collect();
            let paths: Vec<String> = there.iter().map(|e| e.entry.abs_path.clone()).collect();
            let sizes = weigh_folders(&paths, Duration::from_secs(60), 6);
            for (entry, bytes) in there.iter_mut().zip(sizes) {
                entry.entry.bytes = bytes;
            }
        }
        let mut over_cap: Vec<OverCap> = Vec::new();
        for row in rows.iter().filter(|r| r.status.as_deref() != Some("error") && self.is_ours(&r.abs_path)) {
            match over_cap.iter_mut().find(|o| o.project_id == row.project_id) {
                Some(over) => over.count += 1,
                None => over_cap.push(OverCap { project_id: row.project_id.clone(), count: 1, max: settings.max_per_project }),
            }
        }
        over_cap.retain(|o| o.count > o.max);
        // Asked with the weights, that is by somebody who opened the list: the
        // first read of the pull requests is slow.
        let branches = if weigh { self.leftover(LeftoverMode::List) } else { Vec::new() };
        Ok(GcPlan { entries, branches, scan_ms, over_cap, settings })
    }
}

fn state_of(status: BranchStatus) -> BranchState {
    match status {
        BranchStatus::Gone => BranchState::Gone,
        BranchStatus::Merged => BranchState::Merged,
        BranchStatus::Unmerged => BranchState::Unmerged,
    }
}

fn mode_of(settings: &GcSettings) -> GcMode {
    if settings.list_only {
        GcMode::List
    } else if settings.saved_only {
        GcMode::Saved
    } else {
        GcMode::Remove
    }
}

/// `topicSessionKey` of `agent-census.ts`.
fn topic_session_key(topic_id: &str) -> String {
    format!("topic:{}", topic_id.chars().take(8).collect::<String>())
}

fn tracked_entry(wt: &GcWorktree) -> RootPlanEntry {
    RootPlanEntry {
        verdict: RootVerdict { cls: RootClass::Tracked, action: RootAction::Judge, reason: "judged by the sweep".into() },
        abs_path: canonical_text(&wt.abs_path),
        project_id: Some(wt.project_id.clone()),
        row_id: Some(wt.id.clone()),
        bytes: None,
        from: None,
    }
}

impl LiveInside for GcRunner {
    fn seen(&self, path: &str) -> Option<String> {
        let reads = self.burst_reads(true);
        GcRunner::seen(self, &reads, path, Self::row_at(&reads, path))
    }
    fn held_now(&self, path: &str) -> Option<String> {
        let reads = self.burst_reads(true);
        GcRunner::held_now(self, path, Self::row_at(&reads, path))
    }
    fn burst(&self) -> Box<dyn Fn(&str) -> Option<String> + '_> {
        let reads = self.burst_reads(true);
        Box::new(move |path| GcRunner::seen(self, &reads, path, Self::row_at(&reads, path)))
    }
}

/// The host of one sweep. The removing acts count their failures per row.
struct PassHost<'a> {
    runner: &'a GcRunner,
    population: &'a [GcWorktree],
    settings: &'a GcSettings,
    /// The plan writes nothing and asks nobody again.
    preview: bool,
}

impl CleanupPorts for PassHost<'_> {
    fn resolve_task(&self, worktree_id: &str) -> Result<Option<TaskRef>, String> {
        self.runner.ports.task_of(worktree_id)
    }
    fn is_busy(&self, task_id: &str) -> bool {
        self.runner.host.is_in_flight(task_id)
    }
    /// In `saved` a row without its folder stays: closing it prunes git's memory
    /// of every missing folder of the repository.
    fn live_inside(&self, wt: &GcWorktree) -> Option<String> {
        self.runner
            .seen(&self.runner.burst_reads(false), &wt.abs_path, Some(&wt.id))
            .or_else(|| (self.settings.saved_only && !exists(&wt.abs_path)).then(|| "cartella assente: la riga resta".to_owned()))
    }
    fn held_now(&self, wt: &GcWorktree) -> Option<String> {
        if self.preview {
            return self.runner.held_as_read(&wt.id, &wt.abs_path);
        }
        self.runner.held_or_unsaved(&wt.id, &wt.abs_path)
    }
    fn folder_branch(&self, wt: &GcWorktree) -> Option<FolderBranch> {
        folder_branch(wt, &self.runner.repo_of(&wt.project_id)?)
    }
    fn foreign(&self, wt: &GcWorktree) -> bool {
        !self.runner.is_ours(&wt.abs_path)
    }
    fn locked_by_others(&self, wt: &GcWorktree) -> bool {
        lock(&self.runner.locked_by_others).contains(&canonical_text(&wt.abs_path))
    }
    fn disk_present(&self, abs_path: &str) -> bool {
        exists(abs_path)
    }
    fn real_dirt(&self, abs_path: &str) -> Result<Dirt, String> {
        self.runner.host.real_dirt(abs_path)
    }
    fn branch_status(&self, wt: &GcWorktree) -> Result<BranchState, String> {
        let r = self.runner;
        let Some(repo) = r.repo_of(&wt.project_id) else { return Ok(BranchState::Gone) };
        let Some(branch) = wt.branch_name.as_deref().filter(|b| !b.is_empty()) else { return Ok(BranchState::Gone) };
        let status = state_of(r.merged.status(&repo, branch, |repo, branch| r.host.merged_pulls(repo, branch)));
        let off_branch = status != BranchState::Unmerged && holds_work_off_branch(&*r.ports, wt, &repo);
        Ok(if off_branch { BranchState::Unmerged } else { status })
    }
    fn merged_pr_note(&self, wt: &GcWorktree) -> Option<String> {
        let repo = self.runner.repo_of(&wt.project_id)?;
        self.runner.merged.note(&repo, wt.branch_name.as_deref()?)
    }
    fn head_status(&self, wt: &GcWorktree) -> Result<BranchState, String> {
        let repo = self.runner.repo_of(&wt.project_id);
        Ok(head_status_of_checkout(&*self.runner.ports, Path::new(&wt.abs_path), wt.branch_name.as_deref(), wt.mode, repo.as_deref()))
    }
    fn idle_days(&self, task_id: &str) -> Option<f64> {
        self.runner.host.idle_days(task_id)
    }
    fn abandon_after_days(&self) -> f64 {
        self.settings.abandon_days
    }
    fn can_abandon(&self) -> bool {
        true
    }
    fn abandon(&self, task_id: &str, wt: &GcWorktree, reason: &str) -> Result<bool, String> {
        let r = self.runner;
        // The card is still open and its notice speaks of its own branch only:
        // a folder with work elsewhere is not abandoned.
        let elsewhere = wt.mode == Mode::Branch && r.repo_of(&wt.project_id).is_some_and(|repo| holds_work_off_branch(&*r.ports, wt, &repo));
        let done = if elsewhere { Ok(false) } else { r.pin_row(wt) }.and_then(|pinned| {
            if !pinned {
                return Ok(false);
            }
            let repo = r.repo_of(&wt.project_id);
            let notice = abandon_notice_from_repo(reason, repo.as_deref(), wt.branch_name.as_deref(), &Delivery::default());
            r.release_then_free(task_id, wt, Release::Park, &notice)
        });
        r.track(&wt.id, done)
    }
    fn can_unbind(&self) -> bool {
        true
    }
    fn unbind(&self, task_id: &str, wt: &GcWorktree, reason: &str, delivery_landed: bool) -> Result<bool, String> {
        let r = self.runner;
        let commit = r.host.delivery_commit(task_id);
        let delivery = Delivery { landed: delivery_landed, commit: commit.as_deref(), fate: TaskFate::Stays };
        let repo = r.repo_of(&wt.project_id);
        let notice = abandon_notice_from_repo(reason, repo.as_deref(), wt.branch_name.as_deref(), &delivery);
        r.track(&wt.id, r.release_then_free(task_id, wt, Release::KeepStatus, &notice))
    }
    fn delivery_landed(&self, task_id: &str, wt: &GcWorktree) -> Result<Option<bool>, String> {
        let r = self.runner;
        match (r.host.delivery_commit(task_id).filter(|c| !c.is_empty()), r.repo_of(&wt.project_id)) {
            (Some(commit), Some(repo)) => r.host.delivery_is_on_main(&repo, &commit),
            _ => Ok(None),
        }
    }
    fn archive_branch(&self, task_id: &str, wt: &GcWorktree) -> Result<bool, String> {
        Ok(self.runner.repo_of(&wt.project_id).is_some_and(|repo| archive_for_card(&*self.runner.ports, wt, &repo, task_id)))
    }
    fn reap(&self, worktree_id: &str) -> Result<bool, String> {
        let r = self.runner;
        r.teardown_preview_of(worktree_id);
        r.track(worktree_id, r.remove_row(worktree_id, true, false))
    }
    fn can_free_checkout(&self) -> bool {
        true
    }
    fn free_checkout(&self, worktree_id: &str) -> Result<bool, String> {
        let r = self.runner;
        let pinned = self.population.iter().find(|w| w.id == worktree_id).map_or(Ok(true), |wt| r.pin_row(wt));
        let done = pinned.and_then(|pinned| {
            if !pinned {
                return Ok(false);
            }
            r.teardown_preview_of(worktree_id);
            r.remove_row(worktree_id, false, false)
        });
        r.track(worktree_id, done)
    }
    fn own_ignored(&self, wt: &GcWorktree) -> Result<Option<String>, String> {
        Ok(self.runner.kept_by_content(&wt.project_id, &wt.abs_path))
    }
    fn note_on_task(&self, task_id: &str, message: &str, kind: NoteKind) {
        if let Err(error) = self.runner.host.comment(task_id, message, kind) {
            self.runner.host.warn(&format!("[worktree-gc] noteOnTask failed: {error}"));
        }
        self.runner.host.announce_task(task_id);
    }
    /// The branch on the card is what keeps it landable once the folder is gone.
    fn stamp_delivery_branch(&self, task_id: &str, branch: &str) -> Result<(), String> {
        if let Err(error) = self.runner.host.set_delivery_branch(task_id, branch) {
            self.runner.host.warn(&format!("[worktree-gc] stampDeliveryBranch failed: {error}"));
        }
        self.runner.host.announce_task(task_id);
        Ok(())
    }
    fn can_slim(&self) -> bool {
        !self.settings.saved_only
    }
    fn slim(&self, wt: &GcWorktree) -> Result<u64, String> {
        let r = self.runner;
        let name = wt.branch_name.as_deref().unwrap_or(&wt.id);
        if r.something_runs_inside(&wt.id, &wt.abs_path) {
            r.host.log(&format!("[worktree-slim] {name}: qualcosa gira dentro — slim rimandato")); // allow-emdash: log line kept identical to Bun
            return Ok(0);
        }
        let done = r.slim(&wt.abs_path);
        if !done.removed.is_empty() {
            let names: Vec<&str> = done.removed.iter().map(|d| d.rel_path.as_str()).collect();
            r.host.log(&format!("[worktree-slim] {name}: {} liberati — {}", format_mb(done.bytes), names.join(", "))); // allow-emdash: log line kept identical to Bun
        }
        Ok(done.bytes)
    }
    fn can_commit_residue(&self) -> bool {
        true
    }
    fn commit_residue(&self, wt: &GcWorktree) -> Result<bool, String> {
        let r = self.runner;
        if wt.abs_path.is_empty() || !exists(&wt.abs_path) {
            return Ok(false);
        }
        let name = wt.branch_name.as_deref().unwrap_or(&wt.id);
        if r.something_runs_inside(&wt.id, &wt.abs_path) {
            r.host.log(&format!("[worktree-residue] {name}: qualcosa gira dentro — residuo rimandato")); // allow-emdash: log line kept identical to Bun
            return Ok(false);
        }
        // The commit lands on whatever HEAD names: another branch is not this row's to write on.
        if wt.branch_name.as_deref().is_some_and(|b| !b.is_empty() && !head_is_on_branch(Path::new(&wt.abs_path), b)) {
            r.host.log(&format!("[worktree-residue] {name}: the folder is not on this branch, nothing committed"));
            return Ok(false);
        }
        let saved = commit_worktree_residue(Path::new(&wt.abs_path));
        r.host.log(&if saved.ok {
            format!("[worktree-residue] {name}: {} ({})", saved.reason, saved.commit.as_deref().unwrap_or("undefined"))
        } else {
            format!("[worktree-residue] {name}: non salvato — {}", saved.reason) // allow-emdash: log line kept identical to Bun
        });
        Ok(saved.ok)
    }
    fn log(&self, message: &str) {
        self.runner.host.log(message);
    }
}

/// The pass on other tools' worktrees; with `preview` it only takes notes.
struct ForeignPass<'a> {
    runner: &'a GcRunner,
    preview: Option<Vec<(String, PlannedOutcome)>>,
}

impl ForeignPass<'_> {
    fn note(&mut self, id: &str, action: PlannedAction, reason: &str) {
        if let Some(noted) = &mut self.preview {
            noted.push((id.to_owned(), PlannedOutcome { action, reason: reason.to_owned(), slim: false }));
        }
    }
}

impl ForeignHost for ForeignPass<'_> {
    fn is_foreign(&self, path: &str) -> bool {
        !self.runner.is_ours(path)
    }
    fn held(&self, row: &StoredRow) -> bool {
        // A task that cannot be read holds the row.
        self.runner.busy_row(&row.id, &row.abs_path) || !matches!(self.runner.ports.task_of(&row.id), Ok(None))
    }
    fn merged_and_clean(&self, row: &StoredRow) -> Result<bool, String> {
        let r = self.runner;
        let Some(repo) = r.repo_of(&row.project_id) else { return Ok(false) };
        let branch = row.branch_name.as_deref().filter(|b| !b.is_empty());
        let path = Path::new(&row.abs_path);
        // By what HEAD holds now: a merged row may be detached with commits on top.
        if branch.is_none() || !path.exists() || head_status_of_checkout(&*r.ports, path, branch, row.mode, Some(&repo)) != BranchState::Merged {
            return Ok(false);
        }
        let dirt = r.host.real_dirt(&row.abs_path)?;
        Ok(dirt.ok && dirt.paths.is_empty() && !dirt.unregistered)
    }
    fn own_ignored(&self, row: &StoredRow) -> Option<String> {
        self.runner.kept_by_content(&row.project_id, &row.abs_path)
    }
    fn held_now(&self, row: &StoredRow) -> Option<String> {
        if self.preview.is_some() {
            return self.runner.held_as_read(&row.id, &row.abs_path);
        }
        self.runner.held_or_unsaved(&row.id, &row.abs_path)
    }
    fn on_kept(&mut self, id: &str, reason: &str) {
        self.note(id, PlannedAction::Keep, reason);
    }
    fn remove(&mut self, id: &str) -> Result<bool, String> {
        if self.preview.is_some() {
            self.note(id, PlannedAction::Reap, "foreign worktree already on main, clean, nobody inside");
            return Ok(true);
        }
        self.runner.remove_row(id, false, true)
    }
    fn log(&self, message: &str) {
        if self.preview.is_none() {
            self.runner.host.log(message);
        }
    }
}
