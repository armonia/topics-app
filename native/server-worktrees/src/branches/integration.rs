//! `server/services/integration-branch.ts`.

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
