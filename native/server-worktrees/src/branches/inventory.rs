//! `server/services/branch-inventory.ts`: the branches with work outside main, and
//! the task each belongs to.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

use super::support::lines;
use crate::api::git;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BranchRow {
    pub name: String,
    /// Commits that are not on main.
    pub ahead: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum BranchScan {
    Ok { base: String, branches: Vec<BranchRow> },
    NoBase,
    NotARepo,
    /// The only failure of the four: a project on a folder that vanished.
    NoPath,
}

/// Most counters in flight at once, on a git older than 2.41.
const COUNT_CONCURRENCY: usize = 4;
/// The exit code of git's own `fatal:`, an unknown format field included.
const GIT_FATAL: i32 = 128;

pub fn scan_branches_outside_base(project: &Path) -> BranchScan {
    if !project.exists() {
        return BranchScan::NoPath;
    }
    let has = |b: &&str| git(project, &["rev-parse", "--verify", "-q", &format!("refs/heads/{b}")]).ok();
    let Some(base) = ["main", "master"].into_iter().find(has) else {
        return if git(project, &["rev-parse", "--git-dir"]).ok() { BranchScan::NoBase } else { BranchScan::NotARepo };
    };
    // One git lists and counts: a process per branch took minutes on a repo with
    // thousands of them.
    let outside = format!("--no-merged={base}");
    let counted = git(project, &["for-each-ref", &format!("--format=%(ahead-behind:{base}) %(refname:short)"), &outside, "refs/heads"]);
    match counted.code {
        0 => BranchScan::Ok { base: base.to_owned(), branches: lines(&counted.stdout).iter().filter_map(|row| counted_row(row)).collect() },
        // It may be a git without `ahead-behind`. A deadline must not end here: a
        // machine already too slow would get one process per branch.
        GIT_FATAL => count_one_by_one(project, base, &outside),
        _ => BranchScan::NotARepo,
    }
}

/// `<ahead> <behind> <name>`: a branch name holds no spaces.
fn counted_row(row: &str) -> Option<BranchRow> {
    let mut fields = row.splitn(3, ' ');
    let (ahead, _behind, name) = (fields.next()?, fields.next()?, fields.next()?);
    Some(BranchRow { name: name.to_owned(), ahead: ahead.parse().ok()? })
}

/// The same answer from a git without `ahead-behind`: one counter per branch.
fn count_one_by_one(project: &Path, base: &str, outside: &str) -> BranchScan {
    let listed = git(project, &["for-each-ref", "--format=%(refname:short)", outside, "refs/heads"]);
    if !listed.ok() {
        return BranchScan::NotARepo;
    }
    let names = lines(&listed.stdout);
    let counts: Vec<OnceLock<u64>> = names.iter().map(|_| OnceLock::new()).collect();
    let next = AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for _ in 0..COUNT_CONCURRENCY.min(names.len()) {
            scope.spawn(|| {
                while let Some((name, count)) = Some(next.fetch_add(1, Ordering::Relaxed)).and_then(|i| names.get(i).zip(counts.get(i))) {
                    let counted = git(project, &["rev-list", "--count", &format!("{base}..{name}")]);
                    let _ = count.set(counted.stdout.trim().parse().unwrap_or(0));
                }
            });
        }
    });
    let ahead = counts.into_iter().map(|c| c.into_inner().unwrap_or(0));
    BranchScan::Ok { base: base.to_owned(), branches: names.into_iter().zip(ahead).map(|(name, ahead)| BranchRow { name, ahead }).collect() }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskBranchRef {
    pub task_id: String,
    pub task_text: String,
    pub task_status: String,
    #[serde(default)]
    pub delivery_branch: Option<String>,
    #[serde(default)]
    pub worktree_branch: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MatchedBy {
    Delivery,
    Worktree,
    #[serde(rename = "nessuno")]
    Nobody,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InventoryEntry {
    pub name: String,
    pub ahead: u64,
    pub task_id: Option<String>,
    pub task_text: Option<String>,
    pub task_status: Option<String>,
    pub matched_by: MatchedBy,
}

/// What a task declared as delivered wins over the worktree it worked in. There is no
/// match by similar name: a wrong task is worse than none.
pub fn build_branch_inventory(branches: &[BranchRow], tasks: &[TaskBranchRef]) -> Vec<InventoryEntry> {
    let index = |branch_of: fn(&TaskBranchRef) -> &Option<String>| -> HashMap<&str, &TaskBranchRef> {
        tasks.iter().filter_map(|t| Some((branch_of(t).as_deref().filter(|b| !b.is_empty())?, t))).collect()
    };
    let (by_delivery, by_worktree) = (index(|t| &t.delivery_branch), index(|t| &t.worktree_branch));
    let entry = |row: &BranchRow| {
        let (task, matched_by) = match (by_delivery.get(row.name.as_str()), by_worktree.get(row.name.as_str())) {
            (Some(task), _) => (Some(task), MatchedBy::Delivery),
            (None, Some(task)) => (Some(task), MatchedBy::Worktree),
            (None, None) => (None, MatchedBy::Nobody),
        };
        InventoryEntry {
            name: row.name.clone(),
            ahead: row.ahead,
            task_id: task.map(|t| t.task_id.clone()),
            task_text: task.map(|t| t.task_text.clone()),
            task_status: task.map(|t| t.task_status.clone()),
            matched_by,
        }
    };
    branches.iter().map(entry).collect()
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InventorySummary {
    pub total: usize,
    pub orphan: usize,
    pub on_open_tasks: usize,
    pub on_closed_tasks: usize,
}

pub fn summarize_inventory(entries: &[InventoryEntry]) -> InventorySummary {
    let mut summary = InventorySummary { total: entries.len(), ..Default::default() };
    for entry in entries {
        if entry.task_id.as_deref().unwrap_or_default().is_empty() {
            summary.orphan += 1;
        } else if entry.task_status.as_deref() == Some("done") {
            summary.on_closed_tasks += 1;
        } else {
            summary.on_open_tasks += 1;
        }
    }
    summary
}
