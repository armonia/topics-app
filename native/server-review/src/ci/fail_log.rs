//! The part of a failed CI job log a delivery needs: the `(fail)` rows of the
//! test runner and the rows of their failure block.

use std::collections::BTreeSet;
use std::sync::LazyLock;

use regex::Regex;

use super::evidence::CiEvidence;
use super::github::{GithubJob, GithubPort};
use super::js;

const BEFORE: usize = 40;
const MAX_ROWS: usize = 120;
/// Jobs that only summarise a verdict: their log holds no `(fail)` row. A `unit` with its
/// own preparation is not one: it ran the suite.
const SUMMARY_JOBS: [&str; 2] = ["check", "unit"];
const MAX_LOG_JOBS: usize = 4;

pub fn fail_log_excerpt(log: &str) -> Vec<String> {
    static PREFIX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:[^\t]*\t[^\t]*\t)?[0-9]{4}-[0-9][0-9]-[0-9][0-9]T[0-9:.]+Z\s?").expect("static pattern"));
    static RESULT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\((?:pass|fail|skip|todo)\)\s").expect("static pattern"));
    static FAIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\(fail\)\s").expect("static pattern"));
    let rows: Vec<String> = log.split('\n').map(|r| js::trim_end(&PREFIX.replace(r.strip_suffix('\r').unwrap_or(r), "")).to_string()).collect();
    let mut keep = BTreeSet::new();
    for (i, _) in rows.iter().enumerate().filter(|(_, row)| FAIL.is_match(js::trim(row))) {
        // The block of one failure runs back to the previous test result.
        let mut from = i;
        while from > 0 && i - from < BEFORE && !RESULT.is_match(js::trim(&rows[from - 1])) {
            from -= 1;
        }
        keep.extend(from..=i);
    }
    keep.into_iter().map(|i| rows[i].clone()).filter(|r| !js::trim(r).is_empty()).take(MAX_ROWS).collect()
}

/// Does the log of this job hold `(fail)` rows, if it is red.
fn names_tests(job: &GithubJob) -> bool {
    let suite = job.name == "unit" && job.steps.iter().any(|s| s.name == "Preparation done");
    suite || !SUMMARY_JOBS.contains(&job.name.as_str())
}

/// The `(fail)` rows of a red unit row, from the logs of the red jobs that ran
/// the tests. Empty when no log can be read: the row keeps its link.
pub async fn red_log_rows(port: &dyn GithubPort, repo: &str, outcome: &CiEvidence) -> Vec<String> {
    let CiEvidence::Fail { run, .. } = outcome else { return Vec::new() };
    let Ok(jobs) = port.jobs(repo, run.id).await else { return Vec::new() };
    let mut rows = Vec::new();
    let red = jobs.iter().filter(|j| j.conclusion.as_deref() == Some("failure") && names_tests(j));
    for job in red.take(MAX_LOG_JOBS) {
        if let Ok(log) = port.failed_log(repo, job.id).await {
            rows.extend(fail_log_excerpt(&log));
        }
    }
    rows
}

#[cfg(test)]
mod tests {
    use super::super::github::GithubStep;
    use super::*;

    fn job(name: &str, steps: &[&str]) -> GithubJob {
        let steps = steps.iter().map(|s| GithubStep { name: (*s).into(), status: "completed".into(), conclusion: Some("failure".into()) }).collect();
        GithubJob { id: 1, name: name.into(), status: "completed".into(), conclusion: Some("failure".into()), steps }
    }

    #[test]
    fn the_log_read_is_of_the_job_that_ran_the_tests() {
        assert!(names_tests(&job("unit", &["Preparation done", "Unit + integration tests"])));
        assert!(names_tests(&job("pr-unit", &["Unit + integration tests"])));
        assert!(!names_tests(&job("unit", &["Every shard green"])));
        assert!(!names_tests(&job("check", &["Unit + integration tests"])));
    }
}
