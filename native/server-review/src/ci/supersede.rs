//! One open pull request per card: what a redelivery reuses and what it closes.
//!
//! The card's tag in the title is the whole safety: nothing without it is
//! touched, and `main` is never a head. Housekeeping: it says what it did.

use serde::Serialize;

use super::github::{GithubPort, GithubRun, OpenPullRequest, PullRequestRef};
use super::js;
use crate::ports::ci::Got;

/// The tag in the title of the draft: the only link from a pull request to its card.
pub fn card_tag(task_id: &str) -> String {
    format!("(card {})", js::cut(task_id, 8))
}

/// The card's own open pull request already measuring this exact commit: the run
/// is keyed by commit, so a round that finds one pushes and opens nothing.
pub async fn reusable_pull_request(port: &dyn GithubPort, cwd: &str, repo: &str, task_id: &str, sha: &str) -> Got<Option<OpenPullRequest>> {
    let tag = card_tag(task_id);
    let open = port.open_pull_requests(cwd, repo).await?;
    Ok(open.into_iter().find(|p| p.title.contains(&tag) && p.pr.head_ref_oid.as_deref() == Some(sha)))
}

fn is_live(run: &GithubRun) -> bool {
    matches!(run.status.as_str(), "queued" | "in_progress" | "waiting" | "pending")
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Superseded {
    pub closed: Vec<i64>,
    pub cancelled: Vec<i64>,
    pub problems: Vec<String>,
}

/// The delivery whose earlier rounds are closed.
#[derive(Clone, Copy, Debug)]
pub struct Round<'a> {
    pub cwd: &'a str,
    pub repo: &'a str,
    pub task_id: &'a str,
    pub branch: &'a str,
    pub base_branch: &'a str,
}

/// Closes the card's other drafts and cancels their live runs; on the same
/// branch cancels the live runs of an older commit.
pub async fn supersede_previous_delivery(port: &dyn GithubPort, round: Round<'_>, sha: &str, pr: &PullRequestRef) -> Superseded {
    let comment = format!("Superseded by #{}: the card was redelivered on `{}`.", pr.number, round.branch);
    let mut out = close_other_rounds(port, round, Some(pr.number), &comment).await;
    if round.branch != round.base_branch {
        cancel_live(port, round.repo, round.branch, |r| r.head_sha != sha, &mut out).await;
    }
    out
}

async fn cancel_live(port: &dyn GithubPort, repo: &str, head: &str, keep: impl Fn(&GithubRun) -> bool + Send, out: &mut Superseded) {
    let runs = match port.branch_runs(repo, head).await {
        Ok(runs) => runs,
        Err(e) => return out.problems.push(e),
    };
    let ids: Vec<i64> = runs.iter().filter(|r| is_live(r) && keep(r)).map(|r| r.id).collect();
    if ids.is_empty() {
        return;
    }
    let mut answers = port.cancel_runs(repo, &ids).await.into_iter();
    for id in ids {
        match answers.next().unwrap_or_else(|| Err(format!("no answer for run {id}"))) {
            Ok(()) => out.cancelled.push(id),
            Err(e) => out.problems.push(e),
        }
    }
}

/// The card's open DRAFTS on another head, never `keep`: closed with `comment`,
/// their live runs cancelled. One marked ready is somebody's decision.
pub async fn close_other_rounds(port: &dyn GithubPort, round: Round<'_>, keep: Option<i64>, comment: &str) -> Superseded {
    let mut out = Superseded::default();
    let open = match port.open_pull_requests(round.cwd, round.repo).await {
        Ok(open) => open,
        Err(e) => {
            out.problems.push(e);
            return out;
        }
    };
    let tag = card_tag(round.task_id);
    let stale = open.iter().filter(|p| {
        p.title.contains(&tag) && p.is_draft == Some(true) && Some(p.pr.number) != keep && p.head_ref_name != round.branch && p.head_ref_name != round.base_branch
    });
    for old in stale {
        match port.close_pull_request(round.cwd, round.repo, old.pr.number, comment).await {
            Err(e) => out.problems.push(e),
            Ok(()) => {
                out.closed.push(old.pr.number);
                cancel_live(port, round.repo, &old.head_ref_name, |_| true, &mut out).await;
            }
        }
    }
    out
}

/// A new round on a new branch ends the pull requests of the rounds before it,
/// the moment it starts. A checkout on the base branch touches nothing.
pub async fn supersede_earlier_rounds(port: &dyn GithubPort, cwd: &str, task_id: &str, base_branch: &str) -> Superseded {
    let problem = |e: String| Superseded { problems: vec![e], ..Superseded::default() };
    let branch = match port.branch(cwd).await {
        Ok(branch) => branch,
        Err(e) => return problem(e),
    };
    if branch.is_empty() || branch == base_branch {
        return Superseded::default();
    }
    let repo = match port.repo(cwd).await {
        Ok(repo) => repo,
        Err(e) => return problem(e),
    };
    let comment = format!("Superseded: the card started a new round on `{branch}`, this pull request belonged to an earlier one.");
    close_other_rounds(port, Round { cwd, repo: &repo, task_id, branch: &branch, base_branch }, None, &comment).await
}
