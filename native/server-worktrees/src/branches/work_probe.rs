//! `own-branch.ts` and `live-worktree-probe.ts`: what a checkout would leave behind
//! if its card went to another machine.

use std::path::Path;
use std::time::Duration;

use serde::Serialize;

use super::support::quiet_git;
use super::worktree_has_uncommitted;
use crate::git::{worktree_has_no_git, worktree_registration_lost};

/// The branch checked out in `root`, when it has commits past main. `None` = detached,
/// on main itself, nothing ahead, or git could not tell.
pub fn branch_ahead_of_main(root: &Path) -> Option<String> {
    let git = |args: &[&str]| {
        let out = quiet_git(root, args, Duration::from_secs(5));
        out.ok().then(|| out.stdout.trim().to_owned()).filter(|text| !text.is_empty())
    };
    let branch = git(&["rev-parse", "--abbrev-ref", "HEAD"]).filter(|b| !matches!(b.as_str(), "HEAD" | "main" | "master"))?;
    let base = if git(&["rev-parse", "--verify", "--quiet", "origin/main^{commit}"]).is_some() { "origin/main" } else { "main" };
    let ahead: u64 = git(&["rev-list", "--count", &format!("{base}..{branch}")])?.parse().ok()?;
    (ahead > 0).then_some(branch)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LiveWorktreeReading {
    /// `None` = could not look, which is not "clean".
    pub dirty: Option<bool>,
    pub branch: Option<String>,
}

pub fn probe_live_worktree(path: &Path) -> LiveWorktreeReading {
    // Without a `.git` of its own, git would answer for a repository above.
    let readable = !worktree_registration_lost(path) && !worktree_has_no_git(path);
    let dirty = if readable { worktree_has_uncommitted(path, None) } else { None };
    LiveWorktreeReading { dirty, branch: dirty.and_then(|_| branch_ahead_of_main(path)) }
}
