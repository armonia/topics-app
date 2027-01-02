//! `server/services/worktree-gc-pin.ts`: what the collector pins before a folder
//! goes, and what it may not pin.
//!
//! A row names one branch; its folder may sit on another one, or on a detached
//! HEAD. Commits on ANOTHER local branch are safe once that tip is under an
//! archive ref too. Commits on a detached HEAD are reached by the folder alone:
//! nothing is pinned and the folder stays.

use std::path::Path;

use super::head_status::{head_holds_commits_off_branch, other_branch_off_main};
use super::salvage::write_archive_ref;
use crate::api::git;
use crate::branches::{branch_exists_in_repo, custody_ref_name};
use crate::ports::{GcWorktree, WorktreePorts};

fn branch_of(wt: &GcWorktree) -> Option<&str> {
    wt.branch_name.as_deref().filter(|b| !b.is_empty())
}

/// The folder holds work its stored branch does not. An archived tip still
/// counts on another branch: archived is not landed.
pub fn holds_work_off_branch(ports: &dyn WorktreePorts, wt: &GcWorktree, repo: &Path) -> bool {
    let path = Path::new(&wt.abs_path);
    head_holds_commits_off_branch(ports, path, branch_of(wt), repo) || other_branch_off_main(path, branch_of(wt), repo).is_some()
}

/// Pins the other branch the folder sits on. True when nothing would be lost with it.
fn pin_folder_head(ports: &dyn WorktreePorts, wt: &GcWorktree, repo: &Path) -> bool {
    let path = Path::new(&wt.abs_path);
    if !head_holds_commits_off_branch(ports, path, branch_of(wt), repo) {
        return true;
    }
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64);
    other_branch_off_main(path, branch_of(wt), repo).is_some_and(|(branch, sha)| write_archive_ref(repo, &custody_ref_name(&branch, now), &sha))
}

/// Why the folder would stay when its turn to go comes: commits only its detached
/// HEAD reaches, which nothing here pins. Said before the gate is asked, as the
/// round of the finished sessions does.
pub fn detached_work(ports: &dyn WorktreePorts, wt: &GcWorktree, repo: &Path) -> Option<String> {
    let path = Path::new(&wt.abs_path);
    let only_here = head_holds_commits_off_branch(ports, path, branch_of(wt), repo) && other_branch_off_main(path, branch_of(wt), repo).is_none();
    only_here.then(|| "commit non pubblicati: HEAD staccata, su nessun ramo".to_owned())
}

/// Before a checkout is freed: the folder's HEAD, then the stored branch under
/// `refs/topics/archive/<name>`. False when a commit would be left without a ref.
pub fn pin_before_free(ports: &dyn WorktreePorts, wt: &GcWorktree, repo: &Path, name: &str) -> bool {
    let Some(branch) = branch_of(wt) else { return true };
    if !pin_folder_head(ports, wt, repo) {
        return false;
    }
    if !branch_exists_in_repo(repo, Some(branch)) {
        return true;
    }
    let tip = git(repo, &["rev-parse", "--verify", &format!("refs/heads/{branch}^{{commit}}")]);
    (tip.ok() && ports.already_archived(repo, tip.stdout.trim())) || ports.archive_branch(repo, branch, name)
}

/// The archive of a closed card. With its stored branch gone, the branch the
/// folder sits on is what there is to keep.
pub fn archive_for_card(ports: &dyn WorktreePorts, wt: &GcWorktree, repo: &Path, task_id: &str) -> bool {
    let Some(branch) = branch_of(wt) else { return false };
    if branch_exists_in_repo(repo, Some(branch)) {
        return ports.archive_branch(repo, branch, task_id);
    }
    other_branch_off_main(Path::new(&wt.abs_path), Some(branch), repo).is_some() && pin_folder_head(ports, wt, repo)
}

/// The other branch the folder sits on, for the note on the card.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FolderBranch {
    pub branch: String,
    /// The branch the row names no longer exists.
    pub stored_gone: bool,
}

pub fn folder_branch(wt: &GcWorktree, repo: &Path) -> Option<FolderBranch> {
    let stored = branch_of(wt)?;
    let (branch, _) = other_branch_off_main(Path::new(&wt.abs_path), Some(stored), repo)?;
    Some(FolderBranch { branch, stored_gone: !branch_exists_in_repo(repo, Some(stored)) })
}
