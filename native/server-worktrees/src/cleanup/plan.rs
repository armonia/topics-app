//! The cleanup preview (`previewPass`, `worktree-gc-dryrun.ts`,
//! `worktree-plan-payload.ts`): the real decisions over every folder and row, with
//! no effect. Nothing is written, removed or commented.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};
use topics_server_files::{exec, paths};

use super::decide::{BranchState, Mode, MIN_REMOVAL_AGE_MS};
use super::root_plan::{plan_root, RootClass, RootPlanInput};
use super::sweep::{sweep_worktrees, SweepSummary};
use crate::api::Worktree;
use crate::branches::in_lanes;
use crate::lifecycle::{canonical_path, iso_ms, Manager};
use crate::ports::{CleanupPorts, Dirt, GcWorktree, NoteKind, ProjectRef, TaskRef};

/// A `pending` row may be waiting behind other installs.
const PENDING_GRACE_MS: i64 = 10 * 60_000;
const WEIGH_BUDGET: Duration = Duration::from_secs(60);
const WEIGH_LANES: usize = 6;
const DU_MIN: Duration = Duration::from_secs(1);
const DU_MAX: Duration = Duration::from_secs(15);

/// Wraps the real facts, every act a stub that succeeds and changes nothing.
pub struct DryRun<'a>(pub &'a dyn CleanupPorts);

impl CleanupPorts for DryRun<'_> {
    fn resolve_task(&self, worktree_id: &str) -> Result<Option<TaskRef>, String> {
        self.0.resolve_task(worktree_id)
    }
    fn is_busy(&self, task_id: &str) -> Result<bool, String> {
        self.0.is_busy(task_id)
    }
    fn live_inside(&self, wt: &GcWorktree) -> Result<bool, String> {
        self.0.live_inside(wt)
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
    fn can_unbind(&self) -> bool {
        self.0.can_unbind()
    }
    fn delivery_landed(&self, task_id: &str, wt: &GcWorktree) -> Result<Option<bool>, String> {
        self.0.delivery_landed(task_id, wt)
    }
    fn can_free_checkout(&self) -> bool {
        self.0.can_free_checkout()
    }
    fn own_ignored(&self, wt: &GcWorktree) -> Result<Option<String>, String> {
        self.0.own_ignored(wt)
    }
    fn can_commit_residue(&self) -> bool {
        self.0.can_commit_residue()
    }

    // The acts: none of these may reach the real host.
    fn abandon(&self, _: &str, _: &GcWorktree, _: &str) -> Result<bool, String> {
        Ok(true)
    }
    fn unbind(&self, _: &str, _: &GcWorktree, _: &str, _: bool) -> Result<bool, String> {
        Ok(true)
    }
    fn archive_branch(&self, _: &str, _: &GcWorktree) -> Result<bool, String> {
        Ok(true)
    }
    fn reap(&self, _: &str) -> Result<bool, String> {
        Ok(true)
    }
    fn free_checkout(&self, _: &str) -> Result<bool, String> {
        Ok(true)
    }
    fn commit_residue(&self, _: &GcWorktree) -> Result<bool, String> {
        Ok(true)
    }
    fn slim(&self, _: &GcWorktree) -> Result<u64, String> {
        Ok(1)
    }
    fn stamp_delivery_branch(&self, _: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn note_on_task(&self, _: &str, _: &str, _: NoteKind) {}
    fn log(&self, _: &str) {}
}

/// What only the server knows of a preview, beyond the facts of a pass.
pub trait PlanPorts: Send + Sync {
    fn project_name(&self, project_id: &str) -> Option<String>;
    /// `worktree_quarantine_days`.
    fn quarantine_days(&self) -> i64;
    /// `gc_foreign` is `merged`: the pass also removes worktrees of other tools already on main.
    fn removes_merged_foreign(&self) -> bool;
    /// The row failed too many passes in a row and is left alone for now.
    fn resting(&self, worktree_id: &str) -> bool;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
enum PlannedAction {
    Reap,
    ArchiveThenFree,
    FreeCheckout,
    CommitResidueThenFree,
    Abandon,
    Unbind,
    Keep,
    Error,
}

struct Planned {
    action: PlannedAction,
    /// Why it is kept, otherwise empty.
    reason: String,
}

impl From<PlannedAction> for Planned {
    fn from(action: PlannedAction) -> Planned {
        Planned { action, reason: String::new() }
    }
}

/// `describeSweepOutcome`: what the pass over one worktree did.
fn outcome_of(summary: &SweepSummary) -> Planned {
    let action = if summary.errors > 0 {
        PlannedAction::Error
    } else if summary.abandoned > 0 {
        PlannedAction::Abandon
    } else if summary.unbound > 0 {
        PlannedAction::Unbind
    } else if summary.archived > 0 {
        PlannedAction::ArchiveThenFree
    } else if summary.freed > 0 && summary.residue_committed > 0 {
        PlannedAction::CommitResidueThenFree
    } else if summary.freed > 0 {
        PlannedAction::FreeCheckout
    } else if summary.reaped > 0 {
        PlannedAction::Reap
    } else {
        let reason = summary.kept_reasons.first().map(|(reason, _)| reason.clone()).unwrap_or_default();
        return Planned { action: PlannedAction::Keep, reason };
    };
    action.into()
}

fn as_gc(row: &Worktree) -> GcWorktree {
    GcWorktree {
        id: row.id.clone(),
        project_id: row.project_id.clone(),
        abs_path: row.abs_path.clone(),
        branch_name: row.branch_name.clone(),
        mode: match row.mode.as_str() {
            "branch" => Mode::Branch,
            "reuse" => Mode::Reuse,
            _ => Mode::Detached,
        },
        source: row.source.clone(),
        created_at_ms: iso_ms(&row.created_at),
    }
}

/// `collectPopulation` without the repair of `pending` rows. A date nobody can read
/// is an old one here: the sweep still asks everything else.
fn is_judged(manager: &Manager, host: &dyn PlanPorts, row: &Worktree, now_ms: i64) -> bool {
    let older_than = |limit: i64| iso_ms(&row.created_at).is_none_or(|born| now_ms - born >= limit);
    if host.resting(&row.id) {
        return false;
    }
    match row.status.as_str() {
        "error" => older_than(MIN_REMOVAL_AGE_MS),
        "pending" => !manager.is_materialising(&row.id) && older_than(PENDING_GRACE_MS),
        _ => true,
    }
}

fn inside_any(roots: &[PathBuf], path: &str) -> bool {
    roots.iter().any(|root| paths::is_inside(Path::new(path), root))
}

/// `removeMergedForeign` up to the removal. `None`: the answer of the sweep stands.
fn foreign_outcome(facts: &dyn CleanupPorts, row: &Worktree, now_ms: i64) -> Result<Option<Planned>, String> {
    let old = iso_ms(&row.created_at).is_some_and(|born| now_ms - born >= MIN_REMOVAL_AGE_MS);
    if row.status != "ready" || !old || row.branch_name.as_deref().unwrap_or_default().is_empty() {
        return Ok(None);
    }
    let wt = as_gc(row);
    if facts.live_inside(&wt)? || facts.resolve_task(&wt.id)?.is_some() || !facts.disk_present(&wt.abs_path) {
        return Ok(None);
    }
    if facts.head_status(&wt)? != BranchState::Merged {
        return Ok(None);
    }
    let dirt = facts.real_dirt(&wt.abs_path)?;
    if !dirt.ok || !dirt.paths.is_empty() || dirt.unregistered || dirt.no_git {
        return Ok(None);
    }
    Ok(Some(match facts.own_ignored(&wt)? {
        Some(reason) => Planned { action: PlannedAction::Keep, reason },
        None => PlannedAction::Reap.into(),
    }))
}

/// Bytes on disk of each folder. What `du` does not answer in time stays `None`.
fn weigh_folders(folders: &[&Path]) -> Vec<Option<u64>> {
    let deadline = Instant::now() + WEIGH_BUDGET;
    in_lanes(folders, WEIGH_LANES, |folder| {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return None;
        }
        let out = exec::run(&["du", "-sk", &paths::text(folder)], exec::Run::default(), left.clamp(DU_MIN, DU_MAX)).ok()?;
        out.stdout.split_whitespace().next()?.parse::<u64>().ok()?.checked_mul(1024)
    })
}

/// Projects with more worktrees than `max`, in the order of the rows.
fn over_cap(host: &dyn PlanPorts, rows: &[Worktree], roots: &[PathBuf], max: usize) -> Vec<Value> {
    let mut counts: Vec<(&str, usize)> = Vec::new();
    for row in rows.iter().filter(|w| w.status != "error" && inside_any(roots, &w.abs_path)) {
        match counts.iter_mut().find(|(id, _)| *id == row.project_id) {
            Some((_, count)) => *count += 1,
            None => counts.push((&row.project_id, 1)),
        }
    }
    let over = counts.into_iter().filter(|(_, count)| *count > max);
    over.map(|(id, count)| json!({ "projectId": id, "count": count, "max": max, "projectName": host.project_name(id) })).collect()
}

/// The `plan` of `GET /api/worktrees/gc/plan`. `weigh` adds the size of each folder.
pub fn preview_plan(
    manager: &Manager,
    facts: &dyn CleanupPorts,
    host: &dyn PlanPorts,
    max_per_project: usize,
    weigh: bool,
    now_ms: i64,
) -> Result<Value, String> {
    let roots = manager.owned_roots()?;
    let projects: Vec<ProjectRef> = manager.host().projects()?;
    let all = manager.host().worktrees()?;
    let live_inside = |path: &Path| {
        // No row knows this folder: only the path says who is inside.
        facts.live_inside(&GcWorktree {
            id: String::new(),
            project_id: String::new(),
            abs_path: paths::text(path),
            branch_name: None,
            mode: Mode::Detached,
            source: None,
            created_at_ms: None,
        })
    };
    let plan = plan_root(&RootPlanInput {
        roots: &roots,
        rows: &all,
        projects: &projects,
        quarantine_days: host.quarantine_days(),
        now_ms,
        live_inside: &live_inside,
    });

    let rows: Vec<Worktree> = all.into_iter().filter(|w| w.archived_checkout_ref.as_deref().unwrap_or_default().is_empty()).collect();
    let judged: Vec<&Worktree> = rows.iter().filter(|row| is_judged(manager, host, row, now_ms)).collect();
    let mut outcomes: HashMap<&str, Planned> = HashMap::new();
    for row in &judged {
        let summary = sweep_worktrees(&DryRun(facts), &[as_gc(row)], now_ms);
        outcomes.insert(&row.id, outcome_of(&summary));
    }
    if host.removes_merged_foreign() {
        let has_repo = |row: &Worktree| projects.iter().any(|p| p.id == row.project_id && !p.path.is_empty());
        for row in rows.iter().filter(|row| !inside_any(&roots, &row.abs_path) && has_repo(row)) {
            // A fact nobody could read leaves the folder as the sweep left it.
            if let Ok(Some(planned)) = foreign_outcome(facts, row, now_ms) {
                outcomes.insert(&row.id, planned);
            }
        }
    }
    // Two rows on one folder: a judged one wins.
    let ids: HashMap<PathBuf, &str> =
        rows.iter().chain(judged.iter().copied()).map(|w| (canonical_path(Path::new(&w.abs_path)), w.id.as_str())).collect();

    let present: Vec<&Path> = plan.entries.iter().map(|e| e.path.as_path()).filter(|path| weigh && path.exists()).collect();
    let sizes: HashMap<&Path, Option<u64>> = present.iter().copied().zip(weigh_folders(&present)).collect();
    let entries: Vec<Value> = plan
        .entries
        .iter()
        .map(|entry| {
            let planned = ids.get(&entry.path).and_then(|id| outcomes.get(id));
            let kept = planned.filter(|p| p.action == PlannedAction::Keep && !p.reason.is_empty());
            json!({
                "absPath": paths::text(&entry.path),
                "projectId": entry.project_id,
                "projectName": entry.project_id.as_deref().and_then(|id| host.project_name(id)),
                "rowId": entry.row_id,
                "cls": entry.verdict.class,
                "rootAction": entry.verdict.action,
                "plannedAction": planned.map(|p| p.action),
                "reason": kept.map_or(&entry.verdict.reason, |p| &p.reason),
                "bytes": sizes.get(entry.path.as_path()).copied().flatten(),
                "from": entry.from.as_deref().map(paths::text),
            })
        })
        .collect();
    Ok(json!({
        "entries": entries,
        "foreignCount": plan.entries.iter().filter(|e| e.verdict.class == RootClass::Foreign).count(),
        "scanMs": plan.scan_ms.round() as u64,
        "overCap": over_cap(host, &rows, &roots, max_per_project),
    }))
}
