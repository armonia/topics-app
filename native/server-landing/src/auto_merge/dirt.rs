//! Is a worktree's work committed. Two readers: who only advises fails open,
//! who deletes must know whether anybody could look.

use super::types::WorktreeDirtProbe;
use crate::ports::{Answer, Checkouts, LandGit};

/// `ok: false` = nobody could look, and whoever deletes reads it as dirty.
pub fn worktree_dirt_probe(
    git: &dyn LandGit,
    checkouts: &dyn Checkouts,
    path: &str,
) -> Answer<WorktreeDirtProbe> {
    let blind = WorktreeDirtProbe::default();
    if checkouts.registration_lost(path)? {
        return Ok(WorktreeDirtProbe {
            unregistered: true,
            ..blind
        });
    }
    if checkouts.has_no_git(path)? {
        eprintln!("[worktree] {path} has no .git: broken worktree, left untouched");
        return Ok(WorktreeDirtProbe {
            no_git: true,
            ..blind
        });
    }
    match git.git(path, &["status", "--porcelain"]) {
        Ok(status) if status.code == 0 => Ok(WorktreeDirtProbe {
            ok: true,
            paths: checkouts.real_dirt_paths(&status.stdout)?,
            ..blind
        }),
        _ => Ok(blind),
    }
}

/// The uncommitted work of a worktree; empty also when git had no answer, so
/// nothing that deletes may use it.
pub fn worktree_real_dirt(
    git: &dyn LandGit,
    checkouts: &dyn Checkouts,
    path: &str,
) -> Answer<Vec<String>> {
    Ok(worktree_dirt_probe(git, checkouts, path)?.paths)
}

/// Folds the rewritten files into the merge commit. Refuses a folder that is not
/// the root of its own repository: it would stage the one above it.
pub fn amend_with_staged_rewrite(
    git: &dyn LandGit,
    checkouts: &dyn Checkouts,
    cwd: &str,
) -> Answer<bool> {
    if !checkouts.is_own_git_root(cwd)? || git.git(cwd, &["add", "-A"])?.code != 0 {
        return Ok(false);
    }
    git.git(cwd, &["commit", "--amend", "--no-edit"])?;
    Ok(true)
}
