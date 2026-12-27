//! `services/commit-ci-green.ts`: what GitHub says about the CI workflow of one
//! exact commit, with the red of the machine told apart from the red of the code.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use regex::Regex;
use serde::Deserialize;

use super::gh::spawn;
use super::merge_queue_ejection::{classify_ejection, EjectionVerdict};
use super::text::{head, nullable, pattern};
use crate::ports::{GithubJob, GithubStep, Runner};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CommitCi {
    Green,
    /// The jobs the code of the commit made fail, by name.
    Red {
        failed: Vec<String>,
        url: Option<String>,
    },
    Running,
    /// GitHub answered and lists no run of this commit: one appears a few seconds after a push.
    Unlisted,
    /// A run that ended without a verdict, or on the machine's own red.
    Absent,
    /// GitHub did not answer: nothing is known, not even that there is no verdict.
    Unread,
}

/// Runs in the list shared by every waiting delivery: one page of GitHub's API.
const SHARED_RUNS: &str = "100";
const RUN_FIELDS: &str = "databaseId,attempt,headSha,status,conclusion,url";

#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct CiRun {
    #[serde(deserialize_with = "nullable")]
    database_id: u64,
    #[serde(deserialize_with = "nullable")]
    attempt: u64,
    #[serde(deserialize_with = "nullable")]
    head_sha: String,
    #[serde(deserialize_with = "nullable")]
    status: String,
    #[serde(deserialize_with = "nullable")]
    conclusion: String,
    url: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct ViewJob {
    #[serde(deserialize_with = "nullable")]
    database_id: u64,
    #[serde(deserialize_with = "nullable")]
    name: String,
    #[serde(deserialize_with = "nullable")]
    status: String,
    conclusion: Option<String>,
    steps: Option<Vec<GithubStep>>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct View {
    #[serde(deserialize_with = "nullable")]
    jobs: Vec<ViewJob>,
}

/// The runs matching `filter`, newest first; `None`: GitHub did not answer.
fn list_runs(runner: &dyn Runner, repo: &str, filter: &[&str]) -> Option<Vec<CiRun>> {
    let mut argv = vec!["gh", "run", "list"];
    argv.extend_from_slice(filter);
    argv.extend(["--json", RUN_FIELDS]);
    let out = spawn(runner, &argv, repo);
    (out.code == 0)
        .then(|| serde_json::from_str(&out.stdout).ok())
        .flatten()
}

fn list_commit_runs(runner: &dyn Runner, repo: &str, commit: &str) -> Option<Vec<CiRun>> {
    list_runs(
        runner,
        repo,
        &["--commit", commit, "--workflow", "ci.yml", "--limit", "1"],
    )
}

/// The answer must be about this very commit: a green of another one says nothing.
fn is_run_of(run: &CiRun, commit: &str) -> bool {
    let (sha, want) = (run.head_sha.to_lowercase(), commit.to_lowercase());
    if want.len() == 40 && want.bytes().all(|b| b.is_ascii_hexdigit()) {
        sha == want
    } else {
        sha.starts_with(&want)
    }
}

static UNIT_SHARD: LazyLock<Regex> = LazyLock::new(|| pattern(r"^unit \([0-9]+\)$"));

fn is_own(jobs: &[GithubJob]) -> bool {
    matches!(classify_ejection(jobs, None), EjectionVerdict::Own { .. })
}

/// The failed jobs the card's code wrote: a lost runner, a set-up step or a time
/// limit is the machine's red.
fn own_red_jobs(jobs: &[GithubJob]) -> Vec<String> {
    if !is_own(jobs) {
        return Vec::new();
    }
    // `unit` only sums up its shards: when one of them is not green, the shard says whose red it is.
    let shard_red = jobs.iter().any(|j| {
        UNIT_SHARD.is_match(&j.name)
            && !matches!(j.conclusion.as_deref(), Some("success" | "skipped"))
    });
    jobs.iter()
        .filter(|j| matches!(j.conclusion.as_deref(), Some("failure" | "timed_out")))
        // Red only because another job is: they name nothing.
        .filter(|j| {
            !matches!(j.name.as_str(), "verdict" | "check") && !(j.name == "unit" && shard_red)
        })
        .filter(|j| is_own(std::slice::from_ref(j)))
        .map(|j| j.name.clone())
        .collect()
}

fn judge(runner: &dyn Runner, repo: &str, run: &CiRun) -> CommitCi {
    if run.status != "completed" {
        return CommitCi::Running;
    }
    match run.conclusion.as_str() {
        "success" => return CommitCi::Green,
        "failure" | "timed_out" => {}
        _ => return CommitCi::Absent,
    }
    let view = spawn(
        runner,
        &[
            "gh",
            "run",
            "view",
            &run.database_id.to_string(),
            "--json",
            "jobs",
        ],
        repo,
    );
    if view.code != 0 {
        return CommitCi::Unread;
    }
    let jobs: Vec<GithubJob> = serde_json::from_str::<View>(&view.stdout)
        .unwrap_or_default()
        .jobs
        .into_iter()
        .map(|j| GithubJob {
            id: j.database_id,
            name: j.name,
            status: j.status,
            conclusion: j.conclusion,
            html_url: None,
            steps: j.steps,
        })
        .collect();
    let failed = own_red_jobs(&jobs);
    if failed.is_empty() {
        CommitCi::Absent
    } else {
        CommitCi::Red {
            failed,
            url: run.url.clone(),
        }
    }
}

type Listed = Option<(Instant, Option<Arc<Vec<CiRun>>>)>;

/// The CI of many commits asked over and over: one list of the latest runs answers
/// all of them for a while, so the calls to GitHub do not grow with the deliveries
/// that wait. A concluded attempt is read once.
#[derive(Default)]
pub struct SharedCommitCi {
    lists: Mutex<HashMap<String, Arc<Mutex<Listed>>>>,
    concluded: Mutex<HashMap<String, CommitCi>>,
    /// Commits asked on their own with no run: one created later shows up in the shared list.
    unlisted: Mutex<HashSet<String>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl SharedCommitCi {
    fn read(&self, runner: &dyn Runner, repo: &str, run: &CiRun) -> CommitCi {
        if run.status != "completed" {
            return CommitCi::Running;
        }
        let key = format!("{repo}:{}:{}", run.database_id, run.attempt);
        if let Some(known) = lock(&self.concluded).get(&key) {
            return known.clone();
        }
        let verdict = judge(runner, repo, run);
        if verdict != CommitCi::Unread {
            lock(&self.concluded).insert(key, verdict.clone());
        }
        verdict
    }

    /// Asks about this commit alone.
    fn own(&self, runner: &dyn Runner, repo: &str, commit: &str) -> CommitCi {
        let Some(runs) = list_commit_runs(runner, repo, commit) else {
            return CommitCi::Unread;
        };
        match runs.first() {
            None => CommitCi::Unlisted,
            Some(run) if is_run_of(run, commit) => self.read(runner, repo, run),
            Some(_) => CommitCi::Absent,
        }
    }

    /// The list of the repository, read again once it is `share` old. Whoever asks meanwhile waits for it.
    fn list(&self, runner: &dyn Runner, repo: &str, share: Duration) -> Option<Arc<Vec<CiRun>>> {
        let entry = lock(&self.lists)
            .entry(repo.to_owned())
            .or_default()
            .clone();
        let mut listed = lock(&entry);
        if let Some((_, runs)) = listed.as_ref().filter(|(at, _)| at.elapsed() < share) {
            return runs.clone();
        }
        let runs = list_runs(
            runner,
            repo,
            &["--workflow", "ci.yml", "--limit", SHARED_RUNS],
        )
        .map(Arc::new);
        *listed = Some((Instant::now(), runs.clone()));
        runs
    }

    /// `fresh`: about this commit now, not from the shared list.
    pub fn ask(
        &self,
        runner: &dyn Runner,
        repo: &str,
        commit: &str,
        fresh: bool,
        share: Duration,
    ) -> CommitCi {
        if repo.is_empty() || commit.is_empty() {
            return CommitCi::Absent;
        }
        if fresh {
            return self.own(runner, repo, commit);
        }
        // A list GitHub refused (the hourly limit) is not asked again one commit at a time.
        let Some(runs) = self.list(runner, repo, share) else {
            return CommitCi::Unread;
        };
        let key = format!("{repo}:{commit}");
        // Listed once, it can also fall off the list again: then it is asked on its own.
        if let Some(run) = runs.iter().find(|r| is_run_of(r, commit)) {
            lock(&self.unlisted).remove(&key);
            return self.read(runner, repo, run);
        }
        if lock(&self.unlisted).contains(&key) {
            return CommitCi::Unlisted;
        }
        let own = self.own(runner, repo, commit);
        if own == CommitCi::Unlisted {
            lock(&self.unlisted).insert(key);
        }
        own
    }
}

/// The red of GitHub's CI in the words the agent reads: the failed jobs by name, on the first line.
pub fn github_red_message(commit: &str, failed: &[String], url: Option<&str>) -> String {
    let names = failed
        .iter()
        .map(|n| format!("**{n}**"))
        .collect::<Vec<_>>()
        .join(", ");
    let log = url
        .filter(|u| !u.is_empty())
        .map(|u| format!("\nLog: {u}"))
        .unwrap_or_default();
    format!(
        "CI di GitHub rossa sul commit consegnato `{}`: {names}.{log}",
        head(commit, 8)
    ) // allow-italian: the wording the agent reads
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ports::{Command, Output};

    /// Answers by the words of the command, and keeps the questions.
    #[derive(Default)]
    struct Gh {
        answers: Mutex<Vec<(&'static str, String)>>,
        asked: Mutex<Vec<String>>,
    }

    impl Gh {
        fn new(answers: &[(&'static str, String)]) -> Self {
            Self {
                answers: Mutex::new(answers.to_vec()),
                asked: Mutex::default(),
            }
        }
        fn asked(&self) -> Vec<String> {
            lock(&self.asked).clone()
        }
    }

    impl Runner for Gh {
        fn run(&self, command: &Command<'_>) -> Output {
            let line = command.argv.join(" ");
            lock(&self.asked).push(line.clone());
            match lock(&self.answers)
                .iter()
                .find(|(words, _)| line.contains(words))
            {
                Some((_, answer)) => Output {
                    code: 0,
                    stdout: answer.clone(),
                    stderr: String::new(),
                },
                None => Output {
                    code: 1,
                    stdout: String::new(),
                    stderr: "down".into(),
                },
            }
        }
    }

    const SHA: &str = "1111111111111111111111111111111111111111";

    fn run(sha: &str, status: &str, conclusion: &str) -> String {
        format!(
            r#"[{{"databaseId":7,"attempt":1,"headSha":"{sha}","status":"{status}","conclusion":"{conclusion}","url":"https://github.test/run"}}]"#
        )
    }

    fn job(name: &str, step: &str, status: &str) -> String {
        let conclusion = if status == "completed" { "failure" } else { "" };
        format!(
            r#"{{"databaseId":1,"name":"{name}","status":"completed","conclusion":"failure","steps":[{{"name":"{step}","status":"{status}","conclusion":"{conclusion}"}}]}}"#
        )
    }

    fn fresh(gh: &Gh) -> CommitCi {
        SharedCommitCi::default().ask(gh, "/r", SHA, true, Duration::ZERO)
    }

    #[test]
    fn only_a_run_of_the_very_commit_is_an_answer() {
        assert_eq!(
            fresh(&Gh::new(&[("run list", run(SHA, "completed", "success"))])),
            CommitCi::Green
        );
        assert_eq!(
            fresh(&Gh::new(&[(
                "run list",
                run(&"9".repeat(40), "completed", "success")
            )])),
            CommitCi::Absent
        );
        assert_eq!(
            fresh(&Gh::new(&[("run list", run(SHA, "in_progress", ""))])),
            CommitCi::Running
        );
        assert_eq!(
            fresh(&Gh::new(&[(
                "run list",
                run(SHA, "completed", "cancelled")
            )])),
            CommitCi::Absent
        );
        assert_eq!(
            fresh(&Gh::new(&[("run list", "[]".into())])),
            CommitCi::Unlisted
        );
        assert_eq!(fresh(&Gh::default()), CommitCi::Unread);
        assert_eq!(
            fresh(&Gh::new(&[("run list", "not json".into())])),
            CommitCi::Unread
        );
    }

    #[test]
    fn a_red_names_the_jobs_of_the_code_and_never_the_runner_that_was_lost() {
        let red = |jobs: &[String]| {
            fresh(&Gh::new(&[
                ("run list", run(SHA, "completed", "failure")),
                ("run view 7", format!(r#"{{"jobs":[{}]}}"#, jobs.join(","))),
            ]))
        };
        let named = |names: &[&str]| CommitCi::Red {
            failed: names.iter().map(|n| n.to_string()).collect(),
            url: Some("https://github.test/run".into()),
        };
        let verdict = job("verdict", "Red when a blocking job failed", "completed");
        assert_eq!(
            red(&[
                job("pr-unit", "Run the tests", "completed"),
                job("unit (2)", "Run the tests", "in_progress"),
                verdict.clone()
            ]),
            named(&["pr-unit"])
        );
        assert_eq!(
            red(&[
                job("unit (2)", "Run the tests", "completed"),
                job("unit", "Every shard green", "completed"),
                verdict.clone()
            ]),
            named(&["unit (2)"])
        );
        assert_eq!(red(std::slice::from_ref(&verdict)), CommitCi::Absent);
        assert_eq!(
            red(&[job("unit (2)", "Run the tests", "in_progress"), verdict]),
            CommitCi::Absent
        );
    }

    #[test]
    fn waiting_deliveries_share_one_list_and_each_commit_is_asked_alone_once() {
        let gh = Gh::new(&[
            ("--commit", "[]".into()),
            ("--limit 100", run(&"2".repeat(40), "in_progress", "")),
        ]);
        let (shared, long) = (SharedCommitCi::default(), Duration::from_secs(60));
        for _ in 0..3 {
            assert_eq!(shared.ask(&gh, "/r", SHA, false, long), CommitCi::Unlisted);
            assert_eq!(
                shared.ask(&gh, "/r", &"2".repeat(40), false, long),
                CommitCi::Running
            );
        }
        assert_eq!(gh.asked().len(), 2, "{:?}", gh.asked());
        // A list that is refused is not replaced by one question per commit.
        let down = Gh::default();
        assert_eq!(
            SharedCommitCi::default().ask(&down, "/r", SHA, false, long),
            CommitCi::Unread
        );
        assert_eq!(down.asked().len(), 1);
    }
}
