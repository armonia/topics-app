//! `scripts/lib/git/integration-branch.ts`.

use std::path::Path;

use topics_server_core::{git_known, work_branch};

use crate::api::{git, GitResult};

/// What git printed, empty when it answered with exit 1, `None` when it failed. One that
/// never started reads 1 too, with words on stderr: that is no answer.
pub(super) fn said(out: GitResult) -> Option<String> {
    (out.ok() || (out.code == 1 && out.stderr.is_empty())).then(|| out.stdout.trim().to_owned())
}

/// The branch a repository integrates work on: `git config topics.mainBranch`, then
/// the one `origin/HEAD` points at, then `main`.
pub fn integration_branch(repo: &Path) -> String {
    if let Some(configured) = work_branch::configured(repo) {
        return configured;
    }
    let head = git_known::origin_head(repo, &|| said(git(repo, &["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]))).unwrap_or_default();
    head.strip_prefix("origin/").filter(|b| !b.is_empty()).unwrap_or("main").to_owned()
}

/// The ref a finished land is confirmed against: the local integration branch,
/// or `origin/<branch>` in a checkout that has no local one (`landedRefSync`).
pub fn landed_ref(repo: &Path) -> String {
    let branch = integration_branch(repo);
    // Exit 1 is git's definite "no such ref"; any other failure keeps the local name.
    if git(repo, &["show-ref", "--verify", "--quiet", &format!("refs/heads/{branch}")]).code == 1 { format!("origin/{branch}") } else { branch }
}
