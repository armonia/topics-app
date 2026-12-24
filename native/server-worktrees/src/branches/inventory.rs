//! `server/services/branch-inventory.ts`: the local branches that are not on the
//! base, each with the card that claims it. A branch nobody claims stays listed.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};

use serde_json::{json, Value};

use crate::api::git;

const COUNT_LANES: usize = 4;
const BASE_CANDIDATES: [&str; 2] = ["main", "master"];

/// A card of the project's board, with the two branches it may own.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CardBranch {
    pub task_id: String,
    pub task_text: String,
    pub task_status: String,
    /// `tasks.delivery_branch`: outlives the worktree, so it wins.
    pub delivery_branch: Option<String>,
    /// The branch of the worktree the card works in.
    pub worktree_branch: Option<String>,
}

/// `run` over every item, at most `lanes` at a time, answers in the order of the items.
pub(crate) fn in_lanes<T: Sync, R: Send>(items: &[T], lanes: usize, run: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let next = AtomicUsize::new(0);
    let lane = || {
        let mut done = Vec::new();
        loop {
            let at = next.fetch_add(1, Ordering::Relaxed);
            let Some(item) = items.get(at) else { return done };
            done.push((at, run(item)));
        }
    };
    let mut all: Vec<(usize, R)> = std::thread::scope(|scope| {
        let started: Vec<_> = (0..lanes.min(items.len())).map(|_| scope.spawn(&lane)).collect();
        started.into_iter().flat_map(|one| one.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic))).collect()
    });
    all.sort_by_key(|(at, _)| *at);
    all.into_iter().map(|(_, answer)| answer).collect()
}

/// Each branch with the commits it has over the base. `Err` is why the question has
/// an empty answer: `no-base` or `not-a-repo`.
fn branches_outside_base(repo: &Path) -> Result<Vec<(String, u64)>, &'static str> {
    let has = |name: &&str| git(repo, &["rev-parse", "--verify", "-q", &format!("refs/heads/{name}")]).ok();
    let Some(base) = BASE_CANDIDATES.into_iter().find(has) else {
        return Err(if git(repo, &["rev-parse", "--git-dir"]).ok() { "no-base" } else { "not-a-repo" });
    };
    let listed = git(repo, &["for-each-ref", "--format=%(refname:short)", &format!("--no-merged={base}"), "refs/heads"]);
    if !listed.ok() {
        return Err("not-a-repo");
    }
    let names: Vec<&str> = listed.stdout.lines().map(str::trim).filter(|name| !name.is_empty()).collect();
    Ok(in_lanes(&names, COUNT_LANES, |name| {
        let counted = git(repo, &["rev-list", "--count", &format!("{base}..{name}")]);
        ((*name).to_owned(), counted.stdout.trim().parse::<u64>().unwrap_or(0))
    }))
}

/// The cards by a branch of theirs. Two cards with the same branch: the last one read.
fn claims<'a>(cards: &'a [CardBranch], branch: impl Fn(&'a CardBranch) -> &'a Option<String>) -> HashMap<&'a str, &'a CardBranch> {
    let named = |card: &'a CardBranch| branch(card).as_deref().filter(|name| !name.is_empty()).map(|name| (name, card));
    cards.iter().filter_map(named).collect()
}

/// The answer of `GET /api/worktrees/branches`. `Err` only for a folder that is not
/// there: "no branches" would hide the ones nobody can see.
pub fn branch_inventory(repo: &Path, cards: &[CardBranch]) -> Result<Value, String> {
    if !repo.exists() {
        return Err(format!("git: {} non esiste", repo.display()));
    }
    let summary = |total: usize, orphan: usize, open: usize, closed: usize| {
        json!({ "total": total, "orphan": orphan, "onOpenTasks": open, "onClosedTasks": closed })
    };
    let branches = match branches_outside_base(repo) {
        Ok(branches) => branches,
        Err(reason) => return Ok(json!({ "entries": [], "summary": summary(0, 0, 0, 0), "base": null, "reason": reason })),
    };
    let by_delivery = claims(cards, |card| &card.delivery_branch);
    let by_worktree = claims(cards, |card| &card.worktree_branch);
    let (mut orphan, mut open, mut closed) = (0, 0, 0);
    let mut entries = Vec::with_capacity(branches.len());
    for (name, ahead) in &branches {
        // No match on names that look alike: a wrong card is worse than none.
        let (card, matched_by) = match (by_delivery.get(name.as_str()), by_worktree.get(name.as_str())) {
            (Some(card), _) => (Some(*card), "delivery"),
            (None, Some(card)) => (Some(*card), "worktree"),
            (None, None) => (None, "nessuno"),
        };
        match card.map(|card| card.task_status.as_str()) {
            None => orphan += 1,
            Some("done") => closed += 1,
            Some(_) => open += 1,
        }
        entries.push(json!({
            "name": name,
            "ahead": ahead,
            "taskId": card.map(|c| &c.task_id),
            "taskText": card.map(|c| &c.task_text),
            "taskStatus": card.map(|c| &c.task_status),
            "matchedBy": matched_by,
        }));
    }
    let summary = summary(entries.len(), orphan, open, closed);
    Ok(json!({ "entries": entries, "summary": summary }))
}
