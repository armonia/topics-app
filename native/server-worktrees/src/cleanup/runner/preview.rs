//! The preview of a pass: the same decisions as the pass, nothing written. With
//! hundreds of folders it takes minutes, so it can be followed while it works.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use super::{ForeignPass, GcRunner, PassHost, lock, tracked_entry};
use crate::cleanup::decide::Mode;
use crate::cleanup::disk::{canonical_text, exists};
use crate::cleanup::gc_mode::GcMode;
use crate::cleanup::passes::*;
use crate::cleanup::root_gc::{RootAction, RootPlanEntry};
use crate::cleanup::root_pass::*;
use crate::cleanup::weigh_folders;
use crate::branches::MergedPull;
use topics_server_core::js;
use crate::ports::*;

/// GitHub for one preview: the first question about a repository asks for all its
/// branches, and the answer is kept until the preview ends.
pub(super) struct AskedOnce<'a> {
    host: &'a dyn RunnerPorts,
    branches: HashMap<PathBuf, Vec<String>>,
    answers: Mutex<HashMap<PathBuf, MergedPullsOfEach>>,
}

impl MergedPullPorts for AskedOnce<'_> {
    fn merged_pulls_of(&self, repo: &Path, branch: &str) -> Result<Vec<MergedPull>, String> {
        let mut answers = lock(&self.answers);
        let each = answers
            .entry(repo.to_path_buf())
            .or_insert_with(|| self.branches.get(repo).map(|all| self.host.merged_pulls_of_each(repo, all)).unwrap_or_default());
        each.get(branch).cloned().unwrap_or_else(|| self.host.merged_pulls_of(repo, branch))
    }
    fn merged_pulls(&self, repo: &Path) -> Result<crate::branches::MergedPullsByBranch, String> {
        self.host.merged_pulls(repo)
    }
    fn fetch_origin(&self, repo: &Path) {
        self.host.fetch_origin(repo);
    }
}

/// Where the entries of a plan stand while it is being worked out.
struct Draft<'a> {
    base: Vec<RootPlanEntry>,
    scan_ms: f64,
    id_by_path: HashMap<String, String>,
    outcomes: HashMap<String, PlannedOutcome>,
    /// Row ids still to judge.
    waiting: HashSet<String>,
    over_cap: Vec<OverCap>,
    settings: &'a GcSettings,
}

impl Draft<'_> {
    fn plan(&self) -> GcPlan {
        let mut unjudged = HashSet::new();
        let entries = self
            .base
            .iter()
            .cloned()
            .map(|mut entry: RootPlanEntry| {
                // The root pass leaves these alone in `saved`: a folder without `.git` cannot prove it is saved.
                if self.settings.saved_only && matches!(entry.verdict.action, RootAction::Quarantine | RootAction::Purge) {
                    entry.verdict.action = RootAction::Inventory;
                    entry.verdict.reason = format!("saved only: {}", entry.verdict.reason);
                    return GcPlanEntry { entry, planned: None };
                }
                let id = self.id_by_path.get(&entry.abs_path);
                if id.is_some_and(|id| self.waiting.contains(id)) {
                    unjudged.insert(entry.abs_path.clone());
                }
                let planned = id.filter(|id| !self.waiting.contains(*id)).and_then(|id| self.outcomes.get(id)).cloned();
                GcPlanEntry { entry, planned }
            })
            .collect();
        GcPlan { entries, unjudged, scan_ms: self.scan_ms, over_cap: self.over_cap.clone(), settings: self.settings.clone(), branches: None }
    }
}

fn ids_by_path<'a>(pairs: impl Iterator<Item = (&'a String, &'a String)>) -> HashMap<String, String> {
    pairs.map(|(id, path)| (canonical_text(path), id.clone())).collect()
}

impl GcRunner {
    fn over_cap(&self, rows: &[StoredRow], max: usize) -> Vec<OverCap> {
        let mut over_cap: Vec<OverCap> = Vec::new();
        for row in rows.iter().filter(|r| r.status.as_deref() != Some("error") && self.is_ours(&r.abs_path)) {
            match over_cap.iter_mut().find(|o| o.project_id == row.project_id) {
                Some(over) => over.count += 1,
                None => over_cap.push(OverCap { project_id: row.project_id.clone(), count: 1, max }),
            }
        }
        over_cap.retain(|o| o.count > o.max);
        over_cap
    }

    fn asked_once(&self, population: &[GcWorktree]) -> AskedOnce<'_> {
        let mut branches: HashMap<PathBuf, Vec<String>> = HashMap::new();
        for wt in population.iter().filter(|wt| wt.mode == Mode::Branch) {
            let Some(branch) = wt.branch_name.as_ref().filter(|b| !b.is_empty()) else { continue };
            let Some(repo) = self.repo_of(&wt.project_id) else { continue };
            let all = branches.entry(repo).or_default();
            if !all.contains(branch) {
                all.push(branch.clone());
            }
        }
        AskedOnce { host: &*self.host, branches, answers: Mutex::default() }
    }

    /// `tell` hears the plan as it fills in; what it hears never changes the answer.
    pub(super) fn preview(&self, weigh: bool, tell: Option<&dyn Fn(GcPlan)>) -> Result<GcPlan, String> {
        let settings = self.host.settings();
        // The rows as the database has them, before anything slow.
        if let Some(tell) = tell {
            let rows = self.rows()?;
            let listed: Vec<GcWorktree> = rows.iter().map(StoredRow::as_gc).collect();
            let first = Draft {
                base: listed.iter().map(tracked_entry).collect(),
                scan_ms: 0.0,
                id_by_path: ids_by_path(rows.iter().map(|r| (&r.id, &r.abs_path))),
                outcomes: HashMap::new(),
                waiting: rows.iter().map(|r| r.id.clone()).collect(),
                over_cap: self.over_cap(&rows, settings.max_per_project),
                settings: &settings,
            };
            let mut plan = first.plan();
            // Rows store their path as it is, not canonical.
            plan.unjudged = plan.entries.iter().map(|e| e.entry.abs_path.clone()).collect();
            tell(plan);
        }
        self.refresh_holders();
        let scanned = self.root_pass(&settings).preview()?;
        if let Some(root) = &scanned {
            *lock(&self.locked_by_others) = root.locked_by_others.clone();
        }
        let population = self.population(false)?;
        let rows = self.rows()?;
        let (base, scan_ms) = match scanned {
            Some(root) => (root.plan, root.scan_ms),
            None => (population.iter().map(tracked_entry).collect(), 0.0),
        };
        let mut draft = Draft {
            base,
            scan_ms,
            id_by_path: ids_by_path(rows.iter().map(|r| (&r.id, &r.abs_path)).chain(population.iter().map(|w| (&w.id, &w.abs_path)))),
            outcomes: HashMap::new(),
            waiting: population.iter().map(|w| w.id.clone()).collect(),
            over_cap: self.over_cap(&rows, settings.max_per_project),
            settings: &settings,
        };
        let foreign_too = settings.gc_foreign == GcForeign::Merged;
        let asked = self.asked_once(&population);
        let real = PassHost { runner: self, population: &population, settings: &settings, preview: true, asked: Some(&asked) };
        let now = js::now_ms();
        for wt in &population {
            if let Some(tell) = tell {
                tell(draft.plan());
            }
            let (id, outcome) = plan_one(&real, wt, now);
            // The pass on other tools' worktrees may still overrule theirs.
            if !(foreign_too && !self.is_ours(&wt.abs_path)) {
                draft.waiting.remove(&id);
            }
            draft.outcomes.insert(id, outcome);
        }
        if foreign_too {
            let mut pass = ForeignPass { runner: self, preview: Some(Vec::new()) };
            remove_merged_foreign(&rows, &mut pass, js::now_ms());
            draft.outcomes.extend(pass.preview.unwrap_or_default());
        }
        draft.waiting.clear();
        let mut plan = draft.plan();
        if weigh {
            if let Some(tell) = tell {
                tell(plan.clone());
            }
            let mut there: Vec<&mut GcPlanEntry> = plan.entries.iter_mut().filter(|e| exists(&e.entry.abs_path)).collect();
            let paths: Vec<String> = there.iter().map(|e| e.entry.abs_path.clone()).collect();
            let sizes = weigh_folders(&paths, Duration::from_secs(60), 6);
            for (entry, bytes) in there.iter_mut().zip(sizes) {
                entry.entry.bytes = bytes;
            }
            if let Some(tell) = tell {
                tell(plan.clone());
            }
            // Asked with the weights, that is by somebody who opened the list: the first read
            // of the pull requests is slow.
            plan.branches = Some(self.leftover_branches(GcMode::List)?);
        }
        Ok(plan)
    }

    /// The preview for somebody who is waiting: the finished plan if it comes within
    /// `wait`, else the plan as far as it got and the `run` to ask about again.
    /// `spawn` takes the work off the caller. `None` when the preview failed.
    pub fn plan_within(
        self: &Arc<Self>,
        weigh: bool,
        run: Option<u64>,
        wait: Duration,
        spawn: impl FnOnce(Box<dyn FnOnce() + Send>),
    ) -> Option<PreviewAnswer> {
        let (job, fresh) = self.previews.job(weigh, run);
        if fresh {
            let (runner, job) = (self.clone(), job.clone());
            spawn(Box::new(move || {
                // Also when the preview panics, or its followers would wait for ever.
                let end = Ended(&job);
                let tell = |plan| end.0.say(plan);
                match runner.preview(weigh, Some(&tell)) {
                    Ok(plan) => end.0.say(plan),
                    Err(error) => {
                        lock(&end.0.state).plan = None;
                        runner.host.warn(&format!("[worktree-gc] preview failed: {error}"));
                    }
                }
            }));
        }
        job.answer(wait)
    }

    /// Something changed on disk: a preview already running is not joined any more.
    pub fn forget_previews(&self) {
        lock(&self.previews.jobs).1.clear();
    }
}

/// A preview as far as it got.
pub struct PreviewAnswer {
    pub plan: GcPlan,
    /// `None` when it is finished.
    pub run: Option<u64>,
}

#[derive(Default)]
struct JobState {
    plan: Option<GcPlan>,
    done: bool,
}

struct Job {
    id: u64,
    weigh: bool,
    state: Mutex<JobState>,
    moved: Condvar,
}

impl Job {
    fn say(&self, plan: GcPlan) {
        lock(&self.state).plan = Some(plan);
        self.moved.notify_all();
    }

    fn answer(&self, wait: Duration) -> Option<PreviewAnswer> {
        let until = Instant::now() + wait;
        let mut state = lock(&self.state);
        // Past `wait` only for the first list, which is a read of the database.
        while !state.done {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() && state.plan.is_some() {
                break;
            }
            let nap = if left.is_zero() { Duration::from_millis(100) } else { left };
            state = self.moved.wait_timeout(state, nap).unwrap_or_else(|poisoned| poisoned.into_inner()).0;
        }
        let run = (!state.done).then_some(self.id);
        state.plan.clone().map(|plan| PreviewAnswer { plan, run })
    }
}

struct Ended<'a>(&'a Job);

impl Drop for Ended<'_> {
    fn drop(&mut self) {
        let mut state = lock(&self.0.state);
        // A panic leaves a half plan: that is a failure, not an answer.
        if std::thread::panicking() {
            state.plan = None;
        }
        state.done = true;
        self.0.moved.notify_all();
    }
}

#[derive(Default)]
pub(super) struct Previews {
    /// The last id given, and the previews somebody may still ask about.
    jobs: Mutex<(u64, Vec<Arc<Job>>)>,
}

impl Previews {
    /// The job of `run`, else the one running for the same question, else a new one
    /// (`true`). A finished preview is never the answer to a new question.
    fn job(&self, weigh: bool, run: Option<u64>) -> (Arc<Job>, bool) {
        let mut jobs = lock(&self.jobs);
        let running = |job: &Arc<Job>| !lock(&job.state).done;
        let known = jobs.1.iter().find(|job| Some(job.id) == run).cloned();
        if let Some(job) = known.or_else(|| jobs.1.iter().rev().find(|job| job.weigh == weigh && running(job)).cloned()) {
            return (job, false);
        }
        jobs.0 += 1;
        let job = Arc::new(Job { id: jobs.0, weigh, state: Mutex::default(), moved: Condvar::new() });
        // The last finished ones stay for a follower that has not read the end yet.
        while jobs.1.len() >= 4 {
            jobs.1.remove(0);
        }
        jobs.1.push(job.clone());
        (job, true)
    }
}
