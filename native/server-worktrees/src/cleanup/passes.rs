//! The preview of a pass (`worktree-gc-dryrun.ts`, `worktree-gc-passes.ts`): the
//! real decisions, with every act replaced by a "yes" that does nothing.

use serde::{Deserialize, Serialize};

use super::leftover_branches::LeftoverBranch;
use super::decide::{normalize_keep_reason, BranchState};
use super::pin::FolderBranch;
use super::runner::GcRunSummary;
use super::root_gc::RootPlanEntry;
use super::summary::name_of;
use super::sweep::{sweep_worktrees, SweepSummary};
use crate::ports::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GcForeign {
    Off,
    Merged,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GcSettings {
    pub abandon_days: f64,
    pub gc_foreign: GcForeign,
    pub max_per_project: usize,
    /// Most disk the worktrees may hold together, in bytes of their own. `None`: no cap.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<u64>,
    pub quarantine_days: i64,
    /// Work out the plan and log it, remove nothing.
    #[serde(default)]
    pub list_only: bool,
    /// Remove only what is saved in full (`saved.rs`); neither this nor
    /// `list_only` is the whole plan.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub saved_only: bool,
    /// Why the round may only list although nobody chose `list`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub held: Option<String>,
    /// Nobody has been told about the cleanup yet: this round lists and tells.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub first_round: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum PlannedAction {
    Reap,
    ArchiveThenFree,
    FreeCheckout,
    CommitResidueThenFree,
    Abandon,
    Unbind,
    Keep,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PlannedOutcome {
    pub action: PlannedAction,
    /// Why it is kept, when it is.
    pub reason: String,
    pub slim: bool,
}

/// What the pass over one worktree did, read off its summary.
pub fn describe_sweep_outcome(s: &SweepSummary) -> PlannedOutcome {
    use PlannedAction::*;
    let (action, reason) = if s.errors > 0 {
        (Error, "the decision could not be taken")
    } else if s.abandoned > 0 {
        (Abandon, "")
    } else if s.unbound > 0 {
        (Unbind, "")
    } else if s.archived > 0 {
        (ArchiveThenFree, "")
    } else if s.freed > 0 {
        (if s.residue_committed > 0 { CommitResidueThenFree } else { FreeCheckout }, "")
    } else if s.reaped > 0 {
        (Reap, "")
    } else {
        (Keep, s.kept_reasons.first().map_or("", |(reason, _)| reason))
    };
    PlannedOutcome { action, reason: reason.to_owned(), slim: s.slimmed > 0 }
}

/// The same facts, with every act answering yes and doing nothing.
struct DryRun<'a>(&'a dyn CleanupPorts);

impl CleanupPorts for DryRun<'_> {
    fn resolve_task(&self, worktree_id: &str) -> Result<Option<TaskRef>, String> {
        self.0.resolve_task(worktree_id)
    }
    fn is_busy(&self, task_id: &str) -> bool {
        self.0.is_busy(task_id)
    }
    fn live_inside(&self, wt: &GcWorktree) -> Option<String> {
        self.0.live_inside(wt)
    }
    fn held_now(&self, wt: &GcWorktree) -> Option<String> {
        self.0.held_now(wt)
    }
    fn folder_branch(&self, wt: &GcWorktree) -> Option<FolderBranch> {
        self.0.folder_branch(wt)
    }
    fn foreign(&self, wt: &GcWorktree) -> bool {
        self.0.foreign(wt)
    }
    fn locked_by_others(&self, wt: &GcWorktree) -> bool {
        self.0.locked_by_others(wt)
    }
    fn disk_present(&self, abs_path: &str) -> bool {
        self.0.disk_present(abs_path)
    }
    fn real_dirt(&self, abs_path: &str) -> Result<Dirt, String> {
        self.0.real_dirt(abs_path)
    }
    fn branch_status(&self, wt: &GcWorktree) -> Result<BranchState, String> {
        self.0.branch_status(wt)
    }
    fn merged_pr_note(&self, wt: &GcWorktree) -> Option<String> {
        self.0.merged_pr_note(wt)
    }
    fn head_status(&self, wt: &GcWorktree) -> Result<BranchState, String> {
        self.0.head_status(wt)
    }
    fn idle_days(&self, task_id: &str) -> Option<f64> {
        self.0.idle_days(task_id)
    }
    fn abandon_after_days(&self) -> f64 {
        self.0.abandon_after_days()
    }
    fn can_abandon(&self) -> bool {
        self.0.can_abandon()
    }
    fn abandon(&self, _: &str, _: &GcWorktree, _: &str) -> Result<bool, String> {
        Ok(true)
    }
    fn can_unbind(&self) -> bool {
        self.0.can_unbind()
    }
    fn unbind(&self, _: &str, _: &GcWorktree, _: &str, _: bool) -> Result<bool, String> {
        Ok(true)
    }
    fn delivery_landed(&self, task_id: &str, wt: &GcWorktree) -> Result<Option<bool>, String> {
        self.0.delivery_landed(task_id, wt)
    }
    fn archive_branch(&self, _: &str, _: &GcWorktree) -> Result<bool, String> {
        Ok(true)
    }
    fn reap(&self, _: &str) -> Result<bool, String> {
        Ok(true)
    }
    fn can_free_checkout(&self) -> bool {
        self.0.can_free_checkout()
    }
    fn free_checkout(&self, _: &str) -> Result<bool, String> {
        Ok(true)
    }
    fn own_ignored(&self, wt: &GcWorktree) -> Result<Option<String>, String> {
        self.0.own_ignored(wt)
    }
    fn note_on_task(&self, _: &str, _: &str, _: NoteKind) {}
    fn stamp_delivery_branch(&self, _: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn can_slim(&self) -> bool {
        self.0.can_slim()
    }
    fn slim(&self, _: &GcWorktree) -> Result<u64, String> {
        Ok(1)
    }
    fn can_commit_residue(&self) -> bool {
        self.0.can_commit_residue()
    }
    fn commit_residue(&self, _: &GcWorktree) -> Result<bool, String> {
        Ok(true)
    }
    fn log(&self, _: &str) {}
}

pub fn plan_one(real: &dyn CleanupPorts, wt: &GcWorktree, now_ms: i64) -> (String, PlannedOutcome) {
    let dry = DryRun(real);
    (wt.id.clone(), describe_sweep_outcome(&sweep_worktrees(&dry, std::slice::from_ref(wt), now_ms)))
}

/// Each worktree on its own, in order.
pub fn plan_sweep(real: &dyn CleanupPorts, population: &[GcWorktree], now_ms: i64) -> Vec<(String, PlannedOutcome)> {
    population.iter().map(|wt| plan_one(real, wt, now_ms)).collect()
}

#[derive(Debug, Clone, Serialize)]
pub struct GcPlanEntry {
    #[serde(flatten)]
    pub entry: RootPlanEntry,
    pub planned: Option<PlannedOutcome>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverCap {
    pub project_id: String,
    pub count: usize,
    pub max: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GcPlan {
    pub entries: Vec<GcPlanEntry>,
    /// Paths of the entries not judged yet; empty in a finished plan.
    #[serde(skip)]
    pub unjudged: std::collections::HashSet<String>,
    pub scan_ms: f64,
    pub over_cap: Vec<OverCap>,
    pub settings: GcSettings,
    /// Branches with no worktree whose merged pull request holds them: a `remove`
    /// pass deletes them. Only in a weighed plan, which somebody opened.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branches: Option<Vec<LeftoverBranch>>,
}

/// Does this entry of a plan take something away?
fn goes(e: &GcPlanEntry) -> bool {
    use super::root_gc::RootAction;
    match (&e.planned, e.entry.verdict.action) {
        (Some(planned), RootAction::Judge) => !matches!(planned.action, PlannedAction::Keep | PlannedAction::Error),
        (_, action) => matches!(action, RootAction::Quarantine | RootAction::Purge | RootAction::CloseRow),
    }
}

/// The folders a plan would take away.
pub fn planned_to_go(plan: &GcPlan) -> Vec<String> {
    use super::root_gc::RootAction;
    plan.entries.iter().filter(|e| goes(e) && e.entry.verdict.action != RootAction::CloseRow).map(|e| e.entry.abs_path.clone()).collect()
}

/// A list-only pass: the plan, logged, in the shape of a pass that kept everything.
pub fn list_only_summary(plan: &GcPlan, log: &dyn Fn(&str)) -> GcRunSummary {
    use super::root_gc::RootAction;
    let mut sweep = SweepSummary { total: plan.entries.len(), kept: plan.entries.len(), ..SweepSummary::default() };
    let mut would_go = 0;
    for e in &plan.entries {
        let goes = goes(e);
        let reason = if goes {
            would_go += 1;
            let how = match &e.planned {
                Some(planned) if e.entry.verdict.action == RootAction::Judge => name_of(planned.action),
                _ => name_of(e.entry.verdict.action),
            };
            log(&format!("[worktree-gc] list only, would go: {} ({how})", e.entry.abs_path));
            "solo elenco: si toglierebbe".to_owned()
        } else {
            let said = e.planned.as_ref().map(|p| p.reason.as_str()).filter(|r| !r.is_empty());
            normalize_keep_reason(said.unwrap_or(&e.entry.verdict.reason))
        };
        match sweep.kept_reasons.iter_mut().find(|(known, _)| *known == reason) {
            Some(entry) => entry.1 += 1,
            None => sweep.kept_reasons.push((reason, 1)),
        }
    }
    log(&format!("[worktree-gc] list only: {would_go} of {} would go, nothing removed", sweep.total));
    GcRunSummary { sweep, root: None, foreign_removed: None, capped: None, list_only: true, leftover_branches: None }
}
