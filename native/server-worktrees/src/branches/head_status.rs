//! `server/services/worktree-head-status.ts`: is a `reuse` or `detached` checkout
//! already on main? Whoever could not look keeps the folder: `Unmerged`.

use std::path::Path;

use crate::api::git;
use crate::cleanup::{BranchState, Mode};

use super::own_commits::{commit_is_in, yes_no};
use super::status::{branch_status_from_repo, published_main_ref};

/// Where an archive lives: the refs of the cleanup and the tags of the worktree hook.
const ARCHIVE_REF_PREFIXES: [&str; 2] = ["refs/topics/archive/", "refs/tags/archive/wt-"];

#[derive(Debug, Clone, Copy)]
pub struct HeadStatusRow<'a> {
    pub abs_path: &'a Path,
    pub branch_name: Option<&'a str>,
    pub mode: Mode,
}

/// `Merged` or `Unmerged`, never `Gone`. A folder that is gone, a row without a
/// project and a HEAD with no commit yet have nothing to lose.
pub fn head_status_of_checkout(row: &HeadStatusRow, repo: Option<&Path>) -> BranchState {
    let Some(repo) = repo.filter(|r| !r.as_os_str().is_empty()) else { return BranchState::Merged };
    match row.abs_path.try_exists() {
        Ok(true) => {}
        Ok(false) => return BranchState::Merged,
        Err(_) => return BranchState::Unmerged,
    }
    let head = git(row.abs_path, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    let sha = head.stdout.trim();
    match yes_no(&head) {
        // The repository answered, and HEAD names no commit.
        Some(false) if sha.is_empty() => return BranchState::Merged,
        Some(true) if !sha.is_empty() => {}
        _ => return BranchState::Unmerged,
    }
    if row.mode != Mode::Detached {
        if let Some(branch) = own_branch(row).filter(|b| head_is_on_branch(row.abs_path, b)) {
            match branch_status_from_repo(repo, Some(branch), "main") {
                Ok(BranchState::Merged) => return BranchState::Merged,
                Ok(BranchState::Gone) => {}
                Ok(BranchState::Unmerged) | Err(_) => return BranchState::Unmerged,
            }
        }
    }
    if already_archived(repo, sha) {
        return BranchState::Merged;
    }
    let on_main = published_main_ref(repo).ok().and_then(|main| commit_is_in(repo, sha, &main));
    if on_main == Some(true) { BranchState::Merged } else { BranchState::Unmerged }
}

/// HEAD left the stored branch for commits that are not on main: the folder is
/// their only copy, whatever the branch says.
pub fn head_holds_commits_off_branch(abs_path: &Path, branch_name: Option<&str>, repo: &Path) -> bool {
    let row = HeadStatusRow { abs_path, branch_name, mode: Mode::Detached };
    let Some(branch) = own_branch(&row) else { return false };
    if matches!(abs_path.try_exists(), Ok(false)) || head_is_on_branch(abs_path, branch) {
        return false;
    }
    head_status_of_checkout(&row, Some(repo)) == BranchState::Unmerged
}

fn own_branch<'a>(row: &HeadStatusRow<'a>) -> Option<&'a str> {
    row.branch_name.filter(|b| !b.is_empty())
}

/// HEAD is the stored branch itself. A git that fails says no, and HEAD is judged alone.
fn head_is_on_branch(abs_path: &Path, branch: &str) -> bool {
    let out = git(abs_path, &["symbolic-ref", "-q", "HEAD"]);
    out.ok() && out.stdout.trim().strip_prefix("refs/heads/") == Some(branch)
}

/// Does an archive ref contain the commit? `false` when git cannot tell.
fn already_archived(repo: &Path, sha: &str) -> bool {
    if !(7..=64).contains(&sha.len()) || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return false;
    }
    let out = git(repo, &["for-each-ref", "--contains", sha, "--format=%(refname)", "refs/topics/archive", "refs/tags/archive"]);
    out.ok() && out.stdout.lines().any(|r| ARCHIVE_REF_PREFIXES.iter().any(|p| r.starts_with(p)))
}
