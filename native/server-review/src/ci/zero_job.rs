//! A run that closed with zero jobs is a CI that never started: it is asked to
//! run again, within a ceiling. A run WITH jobs has said something, red
//! included, and is never asked again.

use serde::Serialize;

use super::evidence::CI_CONFIG_PATH;
use super::github::{GithubPort, GithubRun};
use crate::ports::ci::{RerunRecord, RerunStore};

/// One attempt per card every ten minutes.
pub const ZERO_JOB_RERUN_PAUSE_MS: i64 = 10 * 60_000;
/// Six attempts per commit: an hour of trying.
pub const ZERO_JOB_RERUN_MAX: i64 = 6;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ZeroJobRerun {
    TooSoon,
    /// The ceiling is spent: from here only a person moves the card.
    Capped { tries: i64 },
    Unreadable { error: String },
    /// No run of this commit ended empty.
    None,
    Rerun { runs: Vec<i64>, tries: i64, failed: Vec<String> },
}

pub(super) fn is_ci_workflow(run: &GithubRun) -> bool {
    run.path == CI_CONFIG_PATH || run.path.strip_prefix(CI_CONFIG_PATH).is_some_and(|rest| rest.starts_with('@'))
}

/// Asks for one more attempt of every COMPLETED run of `commit` that holds no
/// job. `any_workflow`: a repository whose CI is not `ci.yml`.
pub async fn rerun_zero_job_runs(port: &dyn GithubPort, store: &dyn RerunStore, task_id: &str, repo: &str, commit: &str, any_workflow: bool, now: i64) -> ZeroJobRerun {
    let same = store.get(task_id).await.filter(|r| r.commit == commit);
    if let Some(prev) = &same {
        if prev.tries >= ZERO_JOB_RERUN_MAX {
            return ZeroJobRerun::Capped { tries: prev.tries };
        }
        if now - prev.at < ZERO_JOB_RERUN_PAUSE_MS {
            return ZeroJobRerun::TooSoon;
        }
    }
    let tries = same.map_or(0, |r| r.tries);
    let stamp = |tries| RerunRecord { commit: commit.to_string(), at: now, tries };
    // Stamped for the LOOK: a healthy commit must not be asked of GitHub on every sweep either.
    store.set(task_id, stamp(tries)).await;
    let listed = match port.runs(repo, commit).await {
        Ok(listed) => listed,
        Err(error) => return ZeroJobRerun::Unreadable { error },
    };
    let mut empty = Vec::new();
    for run in listed.iter().filter(|r| (any_workflow || is_ci_workflow(r)) && r.status == "completed") {
        match port.jobs(repo, run.id).await {
            Err(error) => return ZeroJobRerun::Unreadable { error },
            Ok(jobs) if jobs.is_empty() => empty.push(run.id),
            Ok(_) => {}
        }
    }
    if empty.is_empty() {
        return ZeroJobRerun::None;
    }
    let (mut runs, mut failed) = (Vec::new(), Vec::new());
    for id in empty {
        match port.rerun(repo, id).await {
            Ok(()) => runs.push(id),
            Err(e) => failed.push(e),
        }
    }
    // A refused call is not an attempt spent.
    let tries = tries + i64::from(!runs.is_empty());
    store.set(task_id, stamp(tries)).await;
    ZeroJobRerun::Rerun { runs, tries, failed }
}
