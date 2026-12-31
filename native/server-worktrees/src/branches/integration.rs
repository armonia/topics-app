//! `server/services/integration-branch.ts`.

use std::path::Path;

use crate::api::git;

/// The branch a repository integrates work on (`topics_server_core::work_branch`).
pub fn integration_branch(repo: &Path) -> String {
    topics_server_core::work_branch::of(repo)
}

/// The ref a finished land is confirmed against: the local integration branch,
/// or `origin/<branch>` in a checkout that has no local one (`landedRefSync`).
pub fn landed_ref(repo: &Path) -> String {
    let branch = integration_branch(repo);
    // Exit 1 is git's definite "no such ref"; any other failure keeps the local name.
    if git(repo, &["show-ref", "--verify", "--quiet", &format!("refs/heads/{branch}")]).code == 1 { format!("origin/{branch}") } else { branch }
}
