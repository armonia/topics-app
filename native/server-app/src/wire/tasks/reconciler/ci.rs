//! The red of the machine, on the commit a pull request shows
//! (`services/reconciler-topics-ci.ts`, KANBAN-RECON-07): a runner lost, a set-up
//! step, a time limit. It is run again, never sent back to the agent. The attempt
//! number is GitHub's own, so the cap survives a restart.

use std::collections::BTreeMap;

use serde_json::Value;
use topics_server_landing::github::merge_queue_ejection::{classify_ejection, EjectionVerdict};
use topics_server_landing::ports::GithubJob;
use topics_server_review::api::ci::{list_field, repo_from_remote, run_attempt, GithubRun};

use super::Run;
use crate::wire::tasks::date_ms;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::wire::tasks) enum MachineRed {
    /// Nothing to rerun: green, no run, or a red the code wrote.
    None,
    Running { reruns: i64 },
    Machine { reruns: i64, failed_at: Option<i64>, why: String, run_ids: Vec<i64> },
}

fn repo_name(run: &Run, repo_path: &str) -> Result<String, String> {
    let (code, out, err) = run(&["git", "remote", "get-url", "origin"], repo_path);
    if code != 0 {
        return Err(format!("git did not say where origin is: {}", err.trim()));
    }
    repo_from_remote(&out).ok_or_else(|| format!("origin is not a GitHub repository ({})", out.trim()))
}

fn listed(run: &Run, repo_path: &str, path: &str, field: &str) -> Result<Vec<Value>, String> {
    let (code, out, err) = run(&["gh", "api", path], repo_path);
    if code != 0 {
        return Err(format!("gh api {path}: exit {code} {}", err.trim()));
    }
    list_field(&out, field).map_err(|e| format!("gh api {path}: unreadable answer ({e})"))
}

/// An error when GitHub cannot be read.
pub(super) fn read_machine_red(run: &Run, repo_path: &str, head: &str) -> Result<MachineRed, String> {
    let repo = repo_name(run, repo_path)?;
    // The newest run of each workflow: an older one was superseded.
    let mut latest: BTreeMap<String, (GithubRun, Option<i64>)> = BTreeMap::new();
    for row in listed(run, repo_path, &format!("repos/{repo}/actions/runs?head_sha={head}&event=pull_request&per_page=20"), "workflow_runs")? {
        let found = GithubRun::from(&row);
        if latest.get(&found.path).is_none_or(|(kept, _)| kept.id < found.id) {
            let ended = row["updated_at"].as_str().and_then(date_ms).map(|ms| ms as i64);
            latest.insert(found.path.clone(), (found, ended));
        }
    }
    let reruns = latest.values().map(|(r, _)| run_attempt(r) - 1).max().unwrap_or(0).max(0);
    if latest.values().any(|(r, _)| r.status != "completed") {
        return Ok(MachineRed::Running { reruns });
    }
    let (mut why, mut run_ids, mut failed_at) = (Vec::new(), Vec::new(), None);
    for (red, ended) in latest.values() {
        if !matches!(red.conclusion.as_deref(), Some("failure" | "timed_out" | "cancelled" | "startup_failure")) {
            continue;
        }
        let jobs = listed(run, repo_path, &format!("repos/{repo}/actions/runs/{}/jobs?filter=latest&per_page=100", red.id), "jobs")?;
        let jobs: Vec<GithubJob> = serde_json::from_value(Value::Array(jobs)).map_err(|e| format!("the jobs of run {}: {e}", red.id))?;
        // One red of the code and a rerun would only hide it; a run with no jobs has its own door.
        let EjectionVerdict::Environmental { why: broke, proven: true } = classify_ejection(&jobs, None) else { return Ok(MachineRed::None) };
        why.push(broke);
        run_ids.push(red.id);
        failed_at = failed_at.max(*ended);
    }
    Ok(if run_ids.is_empty() { MachineRed::None } else { MachineRed::Machine { reruns, failed_at, why: why.join(", "), run_ids } })
}

/// Reruns the failed jobs, read again first: asking twice changes nothing once
/// they run. `false` = nothing left to rerun.
pub(super) fn rerun_machine_red(run: &Run, repo_path: &str, head: &str) -> Result<bool, String> {
    let MachineRed::Machine { run_ids, .. } = read_machine_red(run, repo_path, head)? else { return Ok(false) };
    let repo = repo_name(run, repo_path)?;
    for id in run_ids {
        let (code, out, err) = run(&["gh", "run", "rerun", &id.to_string(), "--failed", "--repo", &repo], repo_path);
        if code != 0 {
            let said = if err.is_empty() { out } else { err };
            return Err(format!("GitHub refused to rerun run {id}: {}", said.trim().chars().take(200).collect::<String>()));
        }
    }
    Ok(true)
}
