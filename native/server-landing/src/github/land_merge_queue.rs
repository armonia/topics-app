//! The queue mode of the repo behind a card. Any failure to find out is unknown.

use super::merge_queue::MergeQueue;
use crate::ports::{GithubPulls, QueueMode};

/// LAND-16, asked for a card through its repo's origin.
pub fn github_merge_queue_mode(
    repo_path: Option<&str>,
    github: &dyn GithubPulls,
    ask: impl FnOnce(&str, &str) -> QueueMode,
) -> QueueMode {
    let Some(cwd) = repo_path.filter(|p| !p.is_empty()) else {
        return QueueMode::Unknown;
    };
    github
        .repo(cwd)
        .map_or(QueueMode::Unknown, |repo| ask(cwd, &repo))
}

/// The mode the pre-review gate reads: a fresh answer only, never the land's stale fallback.
pub fn fresh_queue_mode(
    repo_path: Option<&str>,
    github: &dyn GithubPulls,
    queue: &MergeQueue,
) -> QueueMode {
    github_merge_queue_mode(repo_path, github, |cwd, repo| queue.fresh_mode(cwd, repo))
}
