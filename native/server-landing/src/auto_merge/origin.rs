//! The branch as origin has it, before anything measures it.

use super::service::MergePorts;
use super::text::{head, trim};
use crate::ports::Answer;

/// Fetches `branch` without forcing it. `Some(reason)` when origin still holds
/// PATCHES the local branch lacks (by patch id: a rebased branch may land).
pub(super) fn fetch_branch(ports: &MergePorts, repo: &str, branch: &str) -> Answer<Option<String>> {
    if !ports.commits.is_plain_branch(branch)? {
        return Ok(None);
    }
    let local = format!("refs/heads/{branch}");
    let _ = ports.git(
        repo,
        &["fetch", "--no-tags", "origin", &format!("{local}:{local}")],
    );
    let Ok(remote) = ports.git(repo, &["ls-remote", "--heads", "origin", &local]) else {
        return Ok(None);
    };
    let sha = if remote.code == 0 {
        remote.stdout.split_whitespace().next().unwrap_or_default()
    } else {
        ""
    };
    if sha.is_empty() || ports.holds(repo, &["merge-base", "--is-ancestor", sha, &local])? {
        return Ok(None);
    }
    // A refused fetch may not have brought the objects: fetch them without moving any ref.
    if !ports.holds(repo, &["cat-file", "-e", &format!("{sha}^{{commit}}")])? {
        let _ = ports.git(repo, &["fetch", "--no-tags", "origin", &local]);
    }
    let cherry = ports.git(repo, &["cherry", &local, sha])?;
    let missing = (cherry.code == 0).then(|| {
        cherry
            .stdout
            .split('\n')
            .filter(|l| l.starts_with('+'))
            .count()
    });
    let short = head(sha, 8);
    let what = match missing {
        Some(0) => return Ok(None),
        Some(n) => format!("{n} commit ({short})"),
        None => format!("commit ({short})"),
    };
    Ok(Some(format!("il ramo `{branch}` su origin ha {what} che questo checkout non ha per patch-id (il fetch non li ha portati: ramo in uso in un worktree o divergente, oppure ribasato con un conflitto risolto, che cambia il patch-id). Se il ramo locale è quello giusto, riallinealo a origin o spingilo prima di atterrare")))
    // allow-italian: shown on the card
}

/// The worktree that has `main` open, from `git worktree list --porcelain`.
pub(super) fn worktree_on(listing: &str, main: &str) -> Option<String> {
    let wanted = format!("branch refs/heads/{main}");
    let mut path: Option<&str> = None;
    let mut open = false;
    for line in listing.split('\n').chain([""]) {
        if trim(line).is_empty() {
            if let (Some(path), true) = (path.filter(|p| !p.is_empty()), open) {
                return Some(path.to_owned());
            }
            (path, open) = (None, false);
        } else if let (None, Some(at)) = (path, line.strip_prefix("worktree ")) {
            path = Some(trim(at));
        } else if trim(line) == wanted {
            open = true;
        }
    }
    None
}
