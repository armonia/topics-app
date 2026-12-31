//! `scripts/lib/git/integration-branch.ts`.

use std::path::Path;

use crate::api::git;

/// The branch a repository integrates work on: `git config topics.mainBranch`, then
/// the one `origin/HEAD` points at, then `main`.
pub fn integration_branch(repo: &Path) -> String {
    let read = |args: &[&str]| {
        let out = git(repo, args);
        if out.ok() { out.stdout.trim().to_owned() } else { String::new() }
    };
    let configured = read(&["config", "--get", "topics.mainBranch"]);
    if !configured.is_empty() {
        return configured;
    }
    let head = read(&["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]);
    head.strip_prefix("origin/").filter(|b| !b.is_empty()).unwrap_or("main").to_owned()
}

/// The ref a finished land is confirmed against: the local integration branch,
/// or `origin/<branch>` in a checkout that has no local one (`landedRefSync`).
pub fn landed_ref(repo: &Path) -> String {
    let branch = integration_branch(repo);
    // Exit 1 is git's definite "no such ref"; any other failure keeps the local name.
    if git(repo, &["show-ref", "--verify", "--quiet", &format!("refs/heads/{branch}")]).code == 1 { format!("origin/{branch}") } else { branch }
}
