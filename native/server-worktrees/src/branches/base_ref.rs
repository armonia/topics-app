//! `server/services/worktree-base-ref.ts`: where a card's branch is born, and what a
//! land measures it against.

use std::path::Path;

use serde::Serialize;

use super::integration_branch;
use super::support::{remote_git, tail_of};
use crate::api::{git, QUERY};
use crate::ports::BranchPorts;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBase {
    /// `None` when there is not even a cached copy.
    #[serde(rename = "ref")]
    pub reference: Option<String>,
    /// Empty when the fetch worked.
    pub fetch_error: String,
}

/// Brings `origin/<branch>` forward and says which reference to use.
pub fn fetch_remote_base(ports: &dyn BranchPorts, repo: &Path, branch: &str) -> RemoteBase {
    let fetch = remote_git(ports, repo, &["fetch", "--no-tags", "origin", branch], QUERY);
    let reference = format!("origin/{branch}");
    let have = git(repo, &["rev-parse", "--verify", "--quiet", &format!("refs/remotes/{reference}")]);
    let fetch_error = if fetch.ok() { String::new() } else { tail_of(&fetch.stderr, 120) };
    let fetch_error = if !fetch.ok() && fetch_error.is_empty() { "fetch fallito".into() } else { fetch_error };
    RemoteBase { reference: have.ok().then_some(reference), fetch_error }
}

/// `origin/<branch>` shares no commit with the local one: it is not where this
/// repository merges, so nothing is judged against it.
pub fn unrelated_origin(repo: &Path, branch: &str) -> bool {
    // `merge-base` exits 1 only when there is no common ancestor.
    git(repo, &["merge-base", &format!("refs/heads/{branch}"), &format!("refs/remotes/origin/{branch}")]).code == 1
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LandingBase {
    #[serde(rename = "ref")]
    pub reference: String,
    /// A cached copy, possibly hours old: a land must not judge a branch against it.
    pub stale: bool,
    pub fetch_error: String,
}

/// `origin/<main>`, just fetched; the local main where there is no remote copy or
/// where the two share no commit (a mirror whose history was rewritten).
pub fn resolve_landing_base(ports: &dyn BranchPorts, repo: &Path, main_branch: &str) -> LandingBase {
    let RemoteBase { reference, fetch_error } = fetch_remote_base(ports, repo, main_branch);
    // `merge-base` exits 1 only when there is no common ancestor.
    match reference.filter(|remote| git(repo, &["merge-base", remote, main_branch]).code != 1) {
        Some(reference) => LandingBase { reference, stale: !fetch_error.is_empty(), fetch_error },
        None => LandingBase { reference: main_branch.to_owned(), stale: false, fetch_error },
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeBaseRef {
    pub base_ref: String,
    /// Fell back to `HEAD`: the caller warns.
    pub fallback: bool,
    pub reason: String,
}

/// `origin/<main>`, or the local main while it carries lands nobody published.
/// `published_only` ignores those lands: a node must not deliver somebody else's.
pub fn resolve_worktree_base_ref(ports: &dyn BranchPorts, repo: Option<&Path>, main_ref: Option<&str>, published_only: bool) -> WorktreeBaseRef {
    let head = |reason: String| WorktreeBaseRef { base_ref: "HEAD".into(), fallback: true, reason };
    let Some(repo) = repo.filter(|r| !r.as_os_str().is_empty()) else { return head("progetto senza path di repo".into()) };
    let main_ref = main_ref.map_or_else(|| integration_branch(repo), str::to_owned);
    let RemoteBase { reference, fetch_error } = fetch_remote_base(ports, repo, &main_ref);
    let why = if fetch_error.is_empty() { String::new() } else { format!("fetch di 'origin/{main_ref}' fallito ({fetch_error})") };
    let Some(remote) = reference else {
        return head(if why.is_empty() { format!("nessun 'origin/{main_ref}'") } else { why });
    };
    let ahead = if published_only { 0 } else { local_ahead(repo, &remote, &main_ref) };
    let mut reasons = Vec::new();
    if !why.is_empty() {
        reasons.push(format!("{why}: base dalla copia locale"));
    }
    if ahead > 0 {
        reasons.push(format!("'{main_ref}' locale è avanti di {ahead} commit su origin (land non pubblicati): la base è quello"));
    }
    WorktreeBaseRef { base_ref: if ahead > 0 { main_ref } else { remote }, fallback: false, reason: reasons.join("; ") }
}

fn local_ahead(repo: &Path, remote: &str, branch: &str) -> u64 {
    let out = git(repo, &["rev-list", "--count", &format!("{remote}..{branch}")]);
    if out.ok() { out.stdout.trim().parse().unwrap_or(0) } else { 0 }
}
