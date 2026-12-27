//! Why the merge queue threw a pull request out: the runners, or the card.
//!
//! Only a group whose failed jobs are ALL the runners' goes back in the queue.
//! One job failed on a gate or a test is the card's red.

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;

use super::text::{head, last_lines, pattern, tail, trim, trim_end};
use crate::ports::{GithubJob, MergeGroupRun};

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct GroupFailure {
    pub job: GithubJob,
    pub step: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum GroupVerdict {
    /// Every failed job is the runners': the group says nothing about the card.
    Infra { why: String },
    /// At least one job failed on a step of its own; never empty.
    Own { failed: Vec<GroupFailure> },
    /// Red with no failed job to read.
    Unknown { why: String },
}

/// The jobs that only add up the others.
const AGGREGATE_JOBS: [&str; 2] = ["verdict", "inherited verdict"];

/// Steps that only provision the machine.
static RUNNER_STEP: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?i-u)^(set ?up node\b|set up job$|run actions/setup-node@)"));

/// Whose is the red of a merge group, read from its jobs.
pub fn classify_merge_group(jobs: &[GithubJob]) -> GroupVerdict {
    let failed: Vec<&GithubJob> = jobs
        .iter()
        .filter(|j| j.status == "completed")
        .filter(|j| {
            j.conclusion
                .as_deref()
                .is_some_and(|c| !matches!(c, "" | "success" | "skipped" | "neutral"))
        })
        .collect();
    let own: Vec<&GithubJob> = failed
        .iter()
        .copied()
        .filter(|j| !AGGREGATE_JOBS.contains(&j.name.as_str()))
        .collect();
    let judged = if own.is_empty() { failed } else { own };
    if judged.is_empty() {
        // allow-italian: reason shown on the card
        return GroupVerdict::Unknown {
            why: "il run del gruppo è rosso ma nessun job risulta fallito".into(),
        };
    }
    let (mut red, mut runner) = (Vec::new(), Vec::new());
    for job in judged {
        let step = job
            .steps
            .iter()
            .flatten()
            .find(|s| matches!(s.conclusion.as_deref(), Some("failure" | "timed_out")));
        let conclusion = job.conclusion.as_deref().unwrap_or("");
        match step {
            _ if matches!(conclusion, "cancelled" | "timed_out") => {
                runner.push(format!("{} ({conclusion})", job.name))
            }
            Some(s) if RUNNER_STEP.is_match(&s.name) => {
                runner.push(format!("{} allo step \"{}\"", job.name, s.name))
            } // allow-italian: reason shown on the card
            // An empty step name is no name, as in Bun.
            Some(s) if !s.name.is_empty() => red.push(GroupFailure {
                job: job.clone(),
                step: s.name.clone(),
            }),
            // Failed with no step of its own failed: the runner went away mid-job.
            _ => runner.push(format!("{} (runner perso)", job.name)), // allow-italian: reason shown on the card
        }
    }
    if red.is_empty() {
        GroupVerdict::Infra {
            why: runner.join(", "),
        }
    } else {
        GroupVerdict::Own { failed: red }
    }
}

/// The land's reason when the group is the card's red: job, step, where the log is, and its tail.
pub fn group_red_report(
    pr: u64,
    run: &MergeGroupRun,
    failed: &[GroupFailure],
    log: Option<&str>,
) -> String {
    let jobs: Vec<String> = failed
        .iter()
        .map(|f| {
            let link = f
                .job
                .html_url
                .as_deref()
                .filter(|u| !u.is_empty())
                .map(|u| format!(": {u}"))
                .unwrap_or_default();
            format!("- job `{}` allo step \"{}\"{link}", f.job.name, f.step) // allow-italian: reason shown on the card
        })
        .collect();
    let end = match (log.filter(|l| !l.is_empty()), failed.first()) {
        // allow-italian: reason shown on the card
        (Some(log), Some(first)) => format!(
            "\n\nUltime righe del log di `{}`:\n```\n{log}\n```",
            first.job.name
        ),
        _ => String::new(),
    };
    format!(
        "la merge queue ha scartato la PR #{pr}: il gruppo ({}, {}) è rosso su un job della card, non sui runner:\n{}{end}", // allow-italian: reason shown on the card
        head(&run.sha, 9),
        run.url,
        jobs.join("\n"),
    )
}

/// What the agent does when the merge group went red on its own job.
pub const MERGE_GROUP_RED_INSTRUCTION: &str = concat!(
    "La merge queue ha scartato la tua PR: la CI del gruppo è rossa su un job tuo (un gate o un test), non per un ", // allow-italian: instruction the agent reads on the board
    "guasto dei runner. Qui sotto trovi job, step, link e coda del log. Riproduci il rosso nel tuo worktree, correggi ", // allow-italian: instruction the agent reads on the board
    "sul tuo ramo, committa, poi rimetti in review con update_task(status=\"review\"). Resta vietato toccare main.", // allow-italian: instruction the agent reads on the board
);

static LOG_TIME: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"^\x{FEFF}?[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z ?"));

/// The last lines of a job log, without GitHub's timestamps, short enough for a card.
pub fn log_tail(log: &str) -> String {
    let log = log.replace("\r\n", "\n");
    let lines: Vec<&str> = log
        .split('\n')
        .map(|line| {
            trim_end(
                line.get(LOG_TIME.find(line).map_or(0, |m| m.end())..)
                    .unwrap_or(line),
            )
        })
        .filter(|line| !trim(line).is_empty())
        .collect();
    let kept = last_lines(&lines, 30);
    tail(&kept, 2_000).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn jobs(value: serde_json::Value) -> Vec<GithubJob> {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn one_red_step_of_the_code_outweighs_any_runner_failure() {
        let verdict = classify_merge_group(&jobs(json!([
            { "id": 1, "name": "gates", "status": "completed", "conclusion": "cancelled" },
            { "id": 2, "name": "check", "status": "completed", "conclusion": "failure", "steps": [{ "name": "check:demo", "status": "completed", "conclusion": "failure" }] },
            { "id": 3, "name": "verdict", "status": "completed", "conclusion": "failure", "steps": [{ "name": "Red", "status": "completed", "conclusion": "failure" }] },
        ])));
        let GroupVerdict::Own { failed } = verdict else {
            panic!("{verdict:?}")
        };
        assert_eq!(failed.iter().map(|f| f.job.id).collect::<Vec<_>>(), [2]);
    }

    #[test]
    fn a_red_no_job_explains_is_nobodys() {
        assert!(matches!(
            classify_merge_group(&jobs(
                json!([{ "id": 1, "name": "a", "status": "completed", "conclusion": "success" }])
            )),
            GroupVerdict::Unknown { .. }
        ));
    }
}
