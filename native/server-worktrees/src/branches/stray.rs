//! `server/services/stray-branches.ts`: commits that live only on another local
//! branch are not a delivery.

use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

use super::is_plain_branch_name;
use super::support::quiet_git;
use crate::api::QUERY;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StrayBranch {
    pub branch: String,
    /// Commits neither the delivered branch nor origin's default branch has.
    pub ahead: u64,
}

static MOVED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^checkout: moving from (\S+) to (\S+)$").expect("a constant pattern"));

/// The branch names a list of reflog subjects says HEAD moved from or to.
pub fn branches_from_reflog(subjects: &str) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for moved in subjects.split('\n').filter_map(|line| MOVED.captures(line.trim())) {
        for name in [&moved[1], &moved[2]] {
            if is_plain_branch_name(name) && !names.iter().any(|n| n == name) {
                names.push(name.to_owned());
            }
        }
    }
    names
}

/// `None` = could not be read.
pub fn stray_branches(worktree: &Path, delivered: &str) -> Option<Vec<StrayBranch>> {
    let git = |args: &[&str]| quiet_git(worktree, args, QUERY);
    let log = git(&["reflog", "show", "--format=%gs", "HEAD"]);
    if !log.ok() {
        return None;
    }
    let work = topics_server_core::work_branch::of(worktree);
    let (published, local) = (format!("refs/remotes/origin/{work}"), format!("refs/heads/{work}"));
    let base = if git(&["rev-parse", "--verify", "--quiet", &published]).ok() { &published } else { &local };
    let mut found = Vec::new();
    for branch in branches_from_reflog(&log.stdout) {
        let reference = format!("refs/heads/{branch}");
        if branch == delivered || !git(&["rev-parse", "--verify", "--quiet", &reference]).ok() {
            continue;
        }
        let count = git(&["rev-list", "--count", &reference, "--not", &format!("refs/heads/{delivered}"), base]);
        if !count.ok() {
            return None;
        }
        let ahead = count.stdout.trim().parse().unwrap_or(0);
        if ahead > 0 {
            found.push(StrayBranch { branch, ahead });
        }
    }
    Some(found)
}

/// The refusal text for the move to review.
pub fn stray_branches_reason(delivered: &str, stray: &[StrayBranch]) -> String {
    let list: Vec<String> = stray.iter().map(|s| format!("{} ({} commit)", s.branch, s.ahead)).collect();
    format!(
        "commits only on another local branch: {}. The board publishes and lands only your branch \
         `{delivered}`, and nobody pushes the others, so that work would never leave this machine. \
         bring those commits into your branch (git merge or cherry-pick), THEN set status='review'",
        list.join(", ")
    )
}
