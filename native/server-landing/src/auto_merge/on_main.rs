//! Is a delivered commit on main: asked before every "nothing to land", because
//! that answer closes a card.

use super::service::MergePorts;
use super::text::{filled, head};
use crate::api::CommitStatus;
use crate::ports::{Answer, WorkOnMain};

/// Does a merged pull request of `branch` carry `sha`. GitHub silent proves nothing.
pub(super) fn carried_by_merged_pull_request(ports: &MergePorts, repo: &str, branch: &str, sha: &str) -> Answer<bool> {
    let got = ports.pulls.merged_of(repo, branch.strip_prefix("origin/").unwrap_or(branch)).unwrap_or_else(|thrown| Err(format!("Error: {}", thrown.0)));
    ports.steps.merged_pull_request_carries(&got, sha, &|sha, head| ports.holds(repo, &["merge-base", "--is-ancestor", sha, head]))
}

/// Why the delivery of `sha` closes nothing.
pub(crate) const WORK_UNCLEAR: &str = "git non riesce a leggere se il lavoro consegnato è ancora su main"; // allow-italian: reason on the card

/// The commit reached `main` and its change, or a part of it, was taken back
/// afterwards (`Gone`), or git cannot say (`Unclear`). `None`: nothing says it was taken back.
pub(super) fn taken_back(ports: &MergePorts, repo: &str, sha: &str, main: &str) -> Answer<Option<WorkOnMain>> {
    let commits = ports.commits.as_ref();
    if commits.commit_status(repo, sha, main)? == CommitStatus::Reverted {
        return Ok(Some(WorkOnMain::Gone));
    }
    // A partial revert leaves no `Reverted`: on a commit main holds, the whole work is asked.
    if commits.commit_is_in(repo, sha, main)? != Some(true) {
        return Ok(None);
    }
    Ok(Some(commits.work_on_main(repo, sha, main)?).filter(|work| *work != WorkOnMain::There))
}

/// Why `sha` is not on `main`; `None` when it is, by descent, by content, or
/// because a merged pull request of `branch` carried it.
pub(super) fn missing(ports: &MergePorts, repo: &str, sha: &str, main: &str, branch: Option<&str>) -> Answer<Option<String>> {
    let commits = ports.commits.as_ref();
    if commits.commit_is_in(repo, sha, main)? == Some(true) || commits.commit_status(repo, sha, main)? == CommitStatus::Merged {
        return Ok(None);
    }
    if let Some(branch) = branch {
        // The delivery can predate the realign that was squashed: the head that landed
        // speaks for it, but only when it descends from the delivery.
        let mut tip = String::new();
        for reference in [branch.to_owned(), format!("origin/{branch}")] {
            let found = ports.git(repo, &["rev-parse", "--verify", "--quiet", &format!("{reference}^{{commit}}")])?;
            if found.code == 0 {
                tip = filled(Some(&found.stdout)).unwrap_or_default().to_owned();
                break;
            }
        }
        if !tip.is_empty()
            && tip != sha
            && ports.holds(repo, &["merge-base", "--is-ancestor", sha, &tip])?
            && (commits.commit_is_in(repo, &tip, main)? == Some(true) || commits.content_is_on_main(repo, &tip, main)? || commits.content_was_on_main(repo, &tip, main)?)
        {
            return Ok(None);
        }
        // The last witness: the local main can lag GitHub's squash by minutes.
        if carried_by_merged_pull_request(ports, repo, branch, sha)? {
            return Ok(None);
        }
    }
    Ok(Some(format!("il land non ha trovato niente da portare, ma il commit consegnato `{}` non è su {main}: niente è atterrato, e la card non si accetta così", head(sha, 8)))) // allow-italian: shown on the card
}
