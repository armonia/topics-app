//! The part of a failed CI job log a delivery needs: the `(fail)` rows of the
//! test runner and the rows of their failure block.

use std::collections::BTreeSet;
use std::sync::LazyLock;

use regex::Regex;

use super::evidence::{runs_the_suite, CiEvidence};
use super::github::GithubPort;
use super::js;

const BEFORE: usize = 40;
const MAX_ROWS: usize = 120;
/// Jobs that only summarise a verdict, `check` unless it runs the suite itself.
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

/// The `(fail)` rows of a red unit row, from the logs of the red jobs that ran
/// the tests. Empty when no log can be read: the row keeps its link.
pub async fn red_log_rows(port: &dyn GithubPort, repo: &str, outcome: &CiEvidence) -> Vec<String> {
    let CiEvidence::Fail { run, .. } = outcome else { return Vec::new() };
    let Ok(jobs) = port.jobs(repo, run.id).await else { return Vec::new() };
    let mut rows = Vec::new();
    // A job that only summarises a verdict holds no `(fail)` row: `unit`, and the `check` that only added up.
    let red = jobs.iter().filter(|j| j.conclusion.as_deref() == Some("failure") && (runs_the_suite(j) || !SUMMARY_JOBS.contains(&j.name.as_str())));
    for job in red.take(MAX_LOG_JOBS) {
        if let Ok(log) = port.failed_log(repo, job.id).await {
            rows.extend(fail_log_excerpt(&log));
        }
    }
    rows
}
