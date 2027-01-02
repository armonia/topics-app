//! `server/services/worktree-plan-payload.ts` and `worktree-summary.ts`: the plan
//! as the Settings page reads it, and the numbers a machine says about its root.

use std::sync::{Arc, Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use topics_server_core::js;

use super::passes::{GcPlan, PlannedAction};
use super::root_gc::RootClass;
use super::runner::Flight;

const SUMMARY_TTL_MS: i64 = 10 * 60_000;

/// `WorktreePlanEntryPayload` of `shared/worktree-plan.ts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanEntryPayload {
    pub abs_path: String,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub row_id: Option<String>,
    pub cls: String,
    pub root_action: String,
    pub planned_action: Option<String>,
    pub reason: String,
    pub bytes: Option<u64>,
    /// Where a folder in quarantine came from.
    pub from: Option<String>,
    /// The preview has not said yet what would happen to it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub judging: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverCapPayload {
    pub project_id: String,
    pub project_name: Option<String>,
    pub count: usize,
    pub max: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanPayload {
    pub entries: Vec<PlanEntryPayload>,
    pub foreign_count: usize,
    pub scan_ms: i64,
    pub over_cap: Vec<OverCapPayload>,
    /// Entries still to judge.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub pending: usize,
    /// Set while the preview is still working: ask again with it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<u64>,
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

/// The JSON name of an enum without data.
pub(super) fn name_of(value: impl Serialize) -> String {
    serde_json::to_value(value).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default()
}

pub fn to_plan_payload(plan: &GcPlan, project_name: impl Fn(&str) -> Option<String>) -> PlanPayload {
    let mut entries: Vec<PlanEntryPayload> = plan
        .entries
        .iter()
        .map(|e| {
            let kept_for = e.planned.as_ref().filter(|p| p.action == PlannedAction::Keep && !p.reason.is_empty());
            PlanEntryPayload {
                abs_path: e.entry.abs_path.clone(),
                project_id: e.entry.project_id.clone(),
                project_name: e.entry.project_id.as_deref().and_then(&project_name),
                row_id: e.entry.row_id.clone(),
                cls: e.entry.verdict.cls.as_str().to_owned(),
                root_action: name_of(e.entry.verdict.action),
                planned_action: e.planned.as_ref().map(|p| name_of(p.action)),
                reason: kept_for.map_or(&e.entry.verdict.reason, |p| &p.reason).clone(),
                bytes: e.entry.bytes,
                from: e.entry.from.clone(),
                judging: plan.unjudged.contains(&e.entry.abs_path),
            }
        })
        .collect();
    entries.extend(plan.branches.iter().flatten().map(|b| PlanEntryPayload {
        abs_path: format!("{}/{}", b.repo_path, b.branch),
        project_id: b.project_id.clone(),
        project_name: b.project_id.as_deref().and_then(&project_name),
        row_id: None,
        cls: "branch".into(),
        root_action: "delete-branch".into(),
        planned_action: None,
        reason: format!("pull request #{} merged", b.pr),
        bytes: None,
        from: None,
        judging: false,
    }));
    let over = |o: &super::passes::OverCap| OverCapPayload { project_id: o.project_id.clone(), project_name: project_name(&o.project_id), count: o.count, max: o.max };
    PlanPayload {
        foreign_count: plan.entries.iter().filter(|e| e.entry.verdict.cls == RootClass::Foreign).count(),
        entries,
        scan_ms: plan.scan_ms.round() as i64,
        over_cap: plan.over_cap.iter().map(over).collect(),
        pending: plan.unjudged.len(),
        run: None,
    }
}

/// `WorktreeSummary` of `shared/worktree-summary.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSummary {
    pub root: String,
    pub count: usize,
    pub bytes: Option<u64>,
    pub root_free_gb: Option<f64>,
    pub foreign: usize,
    pub ghosts: usize,
    pub orphans: usize,
    pub scan_ms: i64,
    pub at: String,
}

pub fn summarize_plan(plan: &PlanPayload, root: &str, root_free_gb: Option<f64>, at_ms: i64) -> WorktreeSummary {
    let of = |cls: &str| plan.entries.iter().filter(|e| e.cls == cls).count();
    let weighed: Vec<u64> = plan.entries.iter().filter(|e| e.cls != "foreign").filter_map(|e| e.bytes).collect();
    WorktreeSummary {
        root: root.to_owned(),
        count: of("tracked") + of("orphan"),
        bytes: (!weighed.is_empty()).then(|| weighed.iter().sum()),
        root_free_gb: root_free_gb.map(|gb| (gb * 10.0).round() / 10.0),
        foreign: plan.foreign_count,
        ghosts: of("ghost"),
        orphans: of("orphan"),
        scan_ms: plan.scan_ms,
        at: js::iso_time(at_ms),
    }
}

/// Where the numbers come from.
pub trait SummaryHost: Send + Sync {
    /// The weighed plan; `Ok(None)` when there is none now.
    fn plan(&self) -> Result<Option<PlanPayload>, String>;
    fn root(&self) -> String;
    fn free_gb(&self, path: &str) -> Option<f64>;
    fn now_ms(&self) -> i64 {
        js::now_ms()
    }
    fn log(&self, message: &str);
}

struct Measured {
    summary: WorktreeSummary,
    entries: Vec<PlanEntryPayload>,
    at_ms: i64,
}

#[derive(Default)]
struct SummaryState {
    last: Option<Measured>,
    /// Goes up at each `invalidate`: a measure begun before it is thrown away.
    generation: u64,
}

/// The last measure at once, a new one behind it when it is old.
pub struct SummarySource {
    host: Box<dyn SummaryHost>,
    state: Mutex<SummaryState>,
    running: Flight<Option<WorktreeSummary>>,
}

impl SummarySource {
    pub fn new(host: Box<dyn SummaryHost>) -> Arc<Self> {
        Arc::new(SummarySource { host, state: Mutex::default(), running: Flight::new() })
    }

    fn state(&self) -> MutexGuard<'_, SummaryState> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn refresh_if_stale(self: &Arc<Self>) {
        let now = self.host.now_ms();
        let fresh = self.state().last.as_ref().is_some_and(|last| now - last.at_ms < SUMMARY_TTL_MS);
        if !fresh && !self.running.is_running() {
            let source = self.clone();
            let started = std::thread::Builder::new().name("worktree-summary".into()).spawn(move || source.refresh());
            if let Err(error) = started {
                self.host.log(&format!("worktree summary: the measure failed: {error}"));
            }
        }
    }

    pub fn current(self: &Arc<Self>) -> Option<WorktreeSummary> {
        self.refresh_if_stale();
        self.state().last.as_ref().map(|last| last.summary.clone())
    }

    pub fn entries(self: &Arc<Self>) -> Option<Vec<PlanEntryPayload>> {
        self.refresh_if_stale();
        self.state().last.as_ref().map(|last| last.entries.clone())
    }

    /// Measures now; whoever asks meanwhile gets the same answer.
    pub fn refresh(&self) -> Option<WorktreeSummary> {
        self.running.run(|| self.measure()).flatten()
    }

    fn measure(&self) -> Option<WorktreeSummary> {
        let started = self.state().generation;
        let plan = self.host.plan().unwrap_or_else(|error| {
            self.host.log(&format!("worktree summary: the measure failed: {error}"));
            None
        });
        let fresh = plan.map(|plan| {
            let (root, at_ms) = (self.host.root(), self.host.now_ms());
            let summary = summarize_plan(&plan, &root, self.host.free_gb(&root), at_ms);
            Measured { summary, entries: plan.entries, at_ms }
        });
        let mut state = self.state();
        if state.generation == started && fresh.is_some() {
            state.last = fresh;
        }
        state.last.as_ref().map(|last| last.summary.clone())
    }

    pub fn invalidate(&self) {
        let mut state = self.state();
        state.generation += 1;
        state.last = None;
    }
}
