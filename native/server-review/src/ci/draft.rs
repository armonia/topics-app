//! The end of the draft pull request a delivery opened, and of its branch.

use std::path::Path;

use serde::Serialize;
use topics_server_core::readonly_origin;
use topics_server_core::work_branch;

use super::github::{GithubPort, PullRequestRef};
use super::js;
use crate::ports::ci::Got;

/// What the cleanup did, for the receipt on the card.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftCleanup {
    /// The pull request that was closed.
    pub pr: Option<PullRequestRef>,
    /// Origin still had the branch and it is gone now.
    pub branch_deleted: bool,
    /// Why a half of it did not happen: housekeeping, never a gate.
    pub problems: Vec<String>,
}

/// Closes the draft and deletes its remote branch, in this order: GitHub closes
/// by itself a pull request whose head is gone, and `reason` would be lost.
///
/// `close_pr: false` is for a branch on its way into main: GitHub marks it
/// merged by itself, so the branch stays until origin's main carries it.
/// `true` is for one that will never land.
///
/// `keep_branch: true` never deletes it, whatever `close_pr` says: the reviewer asked for it to stay.
pub async fn close_ci_draft(port: &dyn GithubPort, cwd: &str, branch: &str, reason: &str, close_pr: bool, keep_branch: bool) -> DraftCleanup {
    let mut out = DraftCleanup::default();
    let branch = js::trim(branch);
    if branch.is_empty() {
        return out;
    }
    // Nothing can be closed or deleted on a read-only origin: said once, by whoever found out.
    if readonly_origin::is_read_only(Path::new(cwd)) {
        return out;
    }
    // Deleting on origin cannot be undone from here: these two are refused whatever was asked.
    let base = work_branch::of(Path::new(cwd));
    if branch == base || branch == "main" {
        out.problems.push(format!("refused to touch {branch}: that is the integration branch, not a delivery"));
        return out;
    }
    if port.branch(cwd).await.is_ok_and(|here| here == branch) {
        out.problems.push(format!("refused: the checkout {cwd} is itself on {branch}"));
        return out;
    }
    if close_pr {
        match close_pull_request(port, cwd, branch, reason).await {
            Ok(pr) => out.pr = pr,
            Err(e) => out.problems.push(e),
        }
    }
    if keep_branch {
        return out;
    }
    if !close_pr {
        match origin_carries(port, cwd, branch, &base).await {
            Ok(true) => {}
            Ok(false) => {
                out.problems.push(format!("kept `{branch}` on origin: origin/{base} does not carry it yet, and deleting it now would close its pull request instead of letting GitHub mark it merged"));
                return out;
            }
            Err(e) => {
                out.problems.push(e);
                return out;
            }
        }
    }
    match port.delete_remote_branch(cwd, branch).await {
        Ok(deleted) => out.branch_deleted = deleted,
        Err(e) if readonly_origin::note_refusal(Path::new(cwd), &e) => {}
        Err(e) => out.problems.push(e),
    }
    out
}

async fn close_pull_request(port: &dyn GithubPort, cwd: &str, branch: &str, reason: &str) -> Got<Option<PullRequestRef>> {
    let repo = port.repo(cwd).await?;
    let Some(open) = port.open_pull_request(cwd, &repo, branch).await? else { return Ok(None) };
    port.close_pull_request(cwd, &repo, open.number, reason).await?;
    Ok(Some(open))
}

/// Does `origin/main` carry what `origin/<branch>` points at? Both tips come from
/// origin itself; a branch already gone has nothing left to protect.
async fn origin_carries(port: &dyn GithubPort, cwd: &str, branch: &str, into: &str) -> Got<bool> {
    let Some(head) = port.remote_head(cwd, branch).await?.filter(|h| !h.is_empty()) else { return Ok(true) };
    let base = port.remote_head(cwd, into).await?.filter(|h| !h.is_empty());
    let base = base.ok_or_else(|| format!("origin has no {into} to compare `{branch}` against"))?;
    port.contains(cwd, &head, &base).await
}
