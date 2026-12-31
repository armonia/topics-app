//! `server/services/worktree-head-status.ts`: a checkout is judged by what its
//! HEAD holds, not only by the branch its row names.

use std::path::Path;

use super::decide::{BranchState, Mode};
use crate::api::git;
use crate::branches::{branch_status_from_repo, commit_is_in, published_main_ref, BranchStatus};
use crate::ports::WorktreePorts;

/// HEAD in this checkout is the branch itself, not a detached or other one.
pub fn head_is_on_branch(path: &Path, branch: &str) -> bool {
    let head = git(path, &["symbolic-ref", "-q", "HEAD"]);
    head.ok() && head.stdout.trim() == format!("refs/heads/{branch}")
}

/// `Merged` or `Unmerged`; a doubt is `Unmerged`.
pub fn head_status_of_checkout(ports: &dyn WorktreePorts, path: &Path, branch: Option<&str>, mode: Mode, repo: Option<&Path>) -> BranchState {
    let Some(repo) = repo.filter(|_| path.exists()) else { return BranchState::Merged };
    let head = git(path, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    let sha = head.stdout.trim();
    if head.code == 1 && sha.is_empty() {
        // No commit at all yet: nothing to lose.
        return BranchState::Merged;
    }
    if !head.ok() || sha.is_empty() {
        return BranchState::Unmerged;
    }
    if let Some(branch) = branch.filter(|b| !b.is_empty() && mode != Mode::Detached && head_is_on_branch(path, b)) {
        match branch_status_from_repo(repo, Some(branch), &crate::branches::integration_branch(repo)) {
            BranchStatus::Gone => {}
            BranchStatus::Merged => return BranchState::Merged,
            BranchStatus::Unmerged => return BranchState::Unmerged,
        }
    }
    if ports.already_archived(repo, sha) {
        return BranchState::Merged;
    }
    if commit_is_in(repo, sha, &published_main_ref(repo)) == Some(true) { BranchState::Merged } else { BranchState::Unmerged }
}

/// Did the checkout move off its branch with commits nothing else holds?
pub fn head_holds_commits_off_branch(ports: &dyn WorktreePorts, path: &Path, branch: Option<&str>, repo: &Path) -> bool {
    let Some(branch) = branch.filter(|b| !b.is_empty() && path.exists()) else { return false };
    !head_is_on_branch(path, branch) && head_status_of_checkout(ports, path, Some(branch), Mode::Detached, Some(repo)) == BranchState::Unmerged
}

/// The OTHER local branch this folder's HEAD sits on, when its tip is not on main,
/// as (branch, tip). Its commits outlive the folder, so unlike a detached HEAD they
/// can be pinned. `None` also when `repo` does not hold that branch at that commit.
pub fn other_branch_off_main(path: &Path, branch: Option<&str>, repo: &Path) -> Option<(String, String)> {
    let stored = branch.filter(|b| !b.is_empty() && path.exists())?;
    let read = |cwd: &Path, args: &[&str]| {
        let out = git(cwd, args);
        if out.ok() { out.stdout.trim().to_owned() } else { String::new() }
    };
    let head = read(path, &["symbolic-ref", "-q", "HEAD"]);
    let other = head.strip_prefix("refs/heads/").filter(|other| *other != stored)?;
    let sha = read(path, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    if sha.is_empty() || sha != read(repo, &["rev-parse", "--verify", "--quiet", &format!("{head}^{{commit}}")]) {
        return None;
    }
    (commit_is_in(repo, &sha, &published_main_ref(repo)) != Some(true)).then(|| (other.to_owned(), sha))
}
