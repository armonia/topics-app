//! `services/commit-ci-green.ts`: what GitHub says about the CI of one exact commit
//! (the CI workflow, and «Rust server» when the commit has a run of it), with the red of the machine told apart from the red of the code.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use regex::Regex;
use serde::Deserialize;

use super::gh::spawn;
use super::merge_queue_ejection::{classify_ejection, sums_up, EjectionVerdict};
use super::text::{head, nullable, pattern};
use crate::ports::{GithubJob, GithubStep, Runner};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CommitCi {
    Green,
    /// The jobs the code of the commit made fail, by name.
    Red { failed: Vec<String>, url: Option<String> },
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
const COMMIT_RUN_FIELDS: &str = "databaseId,attempt,headSha,status,conclusion,url,workflowName,headBranch";
/// `name:` of server-rs.yml, whose build and tests ci.yml does not run.
const RUST_WORKFLOW: &str = "Rust server";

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
    #[serde(deserialize_with = "nullable")]
    workflow_name: String,
    #[serde(deserialize_with = "nullable")]
    head_branch: String,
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
fn list_runs(runner: &dyn Runner, repo: &str, filter: &[&str], fields: &str) -> Option<Vec<CiRun>> {
    let mut argv = vec!["gh", "run", "list"];
    argv.extend_from_slice(filter);
    argv.extend(["--json", fields]);
    let out = spawn(runner, &argv, repo);
    (out.code == 0).then(|| serde_json::from_str(&out.stdout).ok()).flatten()
}

fn list_commit_runs(runner: &dyn Runner, repo: &str, commit: &str) -> Option<Vec<CiRun>> {
    list_runs(runner, repo, &["--commit", commit, "--workflow", "ci.yml", "--limit", "1"], RUN_FIELDS)
}

/// The answer must be about this very commit: a green of another one says nothing.
fn is_run_of(run: &CiRun, commit: &str) -> bool {
    let (sha, want) = (run.head_sha.to_lowercase(), commit.to_lowercase());
    if want.len() == 40 && want.bytes().all(|b| b.is_ascii_hexdigit()) { sha == want } else { sha.starts_with(&want) }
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
    let shard_red = jobs.iter().any(|j| UNIT_SHARD.is_match(&j.name) && !matches!(j.conclusion.as_deref(), Some("success" | "skipped")));
    jobs.iter()
        .filter(|j| matches!(j.conclusion.as_deref(), Some("failure" | "timed_out")))
        // Red only because another job is: they name nothing.
        .filter(|j| !(sums_up(j) && (j.name != "unit" || shard_red)))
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
    let view = spawn(runner, &["gh", "run", "view", &run.database_id.to_string(), "--json", "jobs"], repo);
    if view.code != 0 {
        return CommitCi::Unread;
    }
    let jobs: Vec<GithubJob> = serde_json::from_str::<View>(&view.stdout)
        .unwrap_or_default()
        .jobs
        .into_iter()
        .map(|j| GithubJob { id: j.database_id, name: j.name, status: j.status, conclusion: j.conclusion, html_url: None, steps: j.steps })
        .collect();
    let failed = own_red_jobs(&jobs);
    if failed.is_empty() { CommitCi::Absent } else { CommitCi::Red { failed, url: run.url.clone() } }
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
    /// Cancelled runs GitHub accepted to run again: it can keep listing the old attempt for a while.
    rerun_asked: Mutex<HashSet<String>>,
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

    /// Asks GitHub once to run a cancelled run again, and says whether a new attempt is
    /// coming. Never for a commit its branch has moved past: the rerun would enter the
    /// concurrency group of the newer run and cancel it.
    fn rerun_cancelled(&self, runner: &dyn Runner, repo: &str, commit: &str, run: &CiRun) -> bool {
        if run.attempt != 1 || run.head_branch.is_empty() {
            return false;
        }
        let key = format!("{repo}:{}", run.database_id);
        if lock(&self.rerun_asked).contains(&key) {
            return true;
        }
        let newest = list_runs(runner, repo, &["--workflow", "server-rs.yml", "--branch", &run.head_branch, "--limit", "1"], RUN_FIELDS);
        if !newest.is_some_and(|runs| runs.first().is_some_and(|newest| is_run_of(newest, commit))) {
            return false;
        }
        if spawn(runner, &["gh", "run", "rerun", &run.database_id.to_string()], repo).code != 0 {
            return false;
        }
        lock(&self.rerun_asked).insert(key);
        true
    }

    /// A green of ci.yml stands only when the «Rust server» run of the commit, if there
    /// is one, passed too. Every workflow is listed and filtered here: asking for one by
    /// file fails on a repository that lacks it.
    fn with_rust(&self, runner: &dyn Runner, repo: &str, commit: &str, ci: CommitCi) -> CommitCi {
        if ci != CommitCi::Green {
            return ci;
        }
        let Some(runs) = list_runs(runner, repo, &["--commit", commit, "--limit", SHARED_RUNS], COMMIT_RUN_FIELDS) else { return CommitCi::Unread };
        let Some(rust) = runs.iter().find(|r| r.workflow_name == RUST_WORKFLOW && is_run_of(r, commit)) else { return ci };
        // Waited for like a run in progress: "no verdict" would send the card to a local
        // measure without Rust tests.
        if rust.status == "completed" && rust.conclusion == "cancelled" && self.rerun_cancelled(runner, repo, commit, rust) {
            return CommitCi::Running;
        }
        self.read(runner, repo, rust)
    }

    /// Asks about this commit alone.
    fn own(&self, runner: &dyn Runner, repo: &str, commit: &str) -> CommitCi {
        let Some(runs) = list_commit_runs(runner, repo, commit) else { return CommitCi::Unread };
        match runs.first() {
            None => CommitCi::Unlisted,
            Some(run) if is_run_of(run, commit) => self.with_rust(runner, repo, commit, self.read(runner, repo, run)),
            Some(_) => CommitCi::Absent,
        }
    }

    /// The list of the repository, read again once it is `share` old. Whoever asks meanwhile waits for it.
    fn list(&self, runner: &dyn Runner, repo: &str, share: Duration) -> Option<Arc<Vec<CiRun>>> {
        let entry = lock(&self.lists).entry(repo.to_owned()).or_default().clone();
        let mut listed = lock(&entry);
        if let Some((_, runs)) = listed.as_ref().filter(|(at, _)| at.elapsed() < share) {
            return runs.clone();
        }
        let runs = list_runs(runner, repo, &["--workflow", "ci.yml", "--limit", SHARED_RUNS], RUN_FIELDS).map(Arc::new);
        *listed = Some((Instant::now(), runs.clone()));
        runs
    }

    /// `fresh`: about this commit now, not from the shared list.
    pub fn ask(&self, runner: &dyn Runner, repo: &str, commit: &str, fresh: bool, share: Duration) -> CommitCi {
        if repo.is_empty() || commit.is_empty() {
            return CommitCi::Absent;
        }
        if fresh {
            return self.own(runner, repo, commit);
        }
        // A list GitHub refused (the hourly limit) is not asked again one commit at a time.
        let Some(runs) = self.list(runner, repo, share) else { return CommitCi::Unread };
        let key = format!("{repo}:{commit}");
        // Listed once, it can also fall off the list again: then it is asked on its own.
        if let Some(run) = runs.iter().find(|r| is_run_of(r, commit)) {
            lock(&self.unlisted).remove(&key);
            return self.with_rust(runner, repo, commit, self.read(runner, repo, run));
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
    let names = failed.iter().map(|n| format!("**{n}**")).collect::<Vec<_>>().join(", ");
    let log = url.filter(|u| !u.is_empty()).map(|u| format!("\nLog: {u}")).unwrap_or_default();
    format!("CI di GitHub rossa sul commit consegnato `{}`: {names}.{log}", head(commit, 8)) // allow-italian: the wording the agent reads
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
            Self { answers: Mutex::new(answers.to_vec()), asked: Mutex::default() }
        }
        fn asked(&self) -> Vec<String> {
            lock(&self.asked).clone()
        }
    }

    impl Runner for Gh {
        fn run(&self, command: &Command<'_>) -> Output {
            let line = command.argv.join(" ");
            lock(&self.asked).push(line.clone());
            match lock(&self.answers).iter().find(|(words, _)| line.contains(words)) {
                Some((_, answer)) => Output { code: 0, stdout: answer.clone(), stderr: String::new() },
                None => Output { code: 1, stdout: String::new(), stderr: "down".into() },
            }
        }
    }

    const SHA: &str = "1111111111111111111111111111111111111111";

    fn run(sha: &str, status: &str, conclusion: &str) -> String {
        format!(r#"[{{"databaseId":7,"attempt":1,"headSha":"{sha}","status":"{status}","conclusion":"{conclusion}","url":"https://github.test/run"}}]"#)
    }

    fn job(name: &str, step: &str, status: &str) -> String {
        let conclusion = if status == "completed" { "failure" } else { "" };
        format!(r#"{{"databaseId":1,"name":"{name}","status":"completed","conclusion":"failure","steps":[{{"name":"{step}","status":"{status}","conclusion":"{conclusion}"}}]}}"#)
    }

    fn fresh(gh: &Gh) -> CommitCi {
        SharedCommitCi::default().ask(gh, "/r", SHA, true, Duration::ZERO)
    }

    #[test]
    fn only_a_run_of_the_very_commit_is_an_answer() {
        assert_eq!(fresh(&Gh::new(&[("run list", run(SHA, "completed", "success"))])), CommitCi::Green);
        assert_eq!(fresh(&Gh::new(&[("run list", run(&"9".repeat(40), "completed", "success"))])), CommitCi::Absent);
        assert_eq!(fresh(&Gh::new(&[("run list", run(SHA, "in_progress", ""))])), CommitCi::Running);
        assert_eq!(fresh(&Gh::new(&[("run list", run(SHA, "completed", "cancelled"))])), CommitCi::Absent);
        assert_eq!(fresh(&Gh::new(&[("run list", "[]".into())])), CommitCi::Unlisted);
        assert_eq!(fresh(&Gh::default()), CommitCi::Unread);
        assert_eq!(fresh(&Gh::new(&[("run list", "not json".into())])), CommitCi::Unread);
    }

    #[test]
    fn a_red_names_the_jobs_of_the_code_and_never_the_runner_that_was_lost() {
        let red = |jobs: &[String]| fresh(&Gh::new(&[("run list", run(SHA, "completed", "failure")), ("run view 7", format!(r#"{{"jobs":[{}]}}"#, jobs.join(",")))]));
        let named = |names: &[&str]| CommitCi::Red { failed: names.iter().map(|n| n.to_string()).collect(), url: Some("https://github.test/run".into()) };
        let verdict = job("verdict", "Red when a blocking job failed", "completed");
        assert_eq!(red(&[job("pr-unit", "Run the tests", "completed"), job("unit (2)", "Run the tests", "in_progress"), verdict.clone()]), named(&["pr-unit"]));
        assert_eq!(red(&[job("unit (2)", "Run the tests", "completed"), job("unit", "Every shard green", "completed"), verdict.clone()]), named(&["unit (2)"]));
        assert_eq!(red(std::slice::from_ref(&verdict)), CommitCi::Absent);
        // The `check` that ran the suite names itself; the one that only added up names nothing.
        let suite = r#"{"databaseId":1,"name":"check","status":"completed","conclusion":"failure","steps":[{"name":"Preparation done","status":"completed","conclusion":"success"},{"name":"Unit + integration tests","status":"completed","conclusion":"failure"}]}"#.to_string();
        assert_eq!(red(&[suite, verdict.clone()]), named(&["check"]));
        assert_eq!(red(&[job("check", "Unit + integration tests", "completed"), verdict.clone()]), CommitCi::Absent);
        assert_eq!(red(&[job("unit (2)", "Run the tests", "in_progress"), verdict]), CommitCi::Absent);
    }

    fn rust_run(conclusion: &str, attempt: u32, sha: &str) -> String {
        let status = if conclusion.is_empty() { "in_progress" } else { "completed" };
        format!(r#"[{{"databaseId":8,"attempt":{attempt},"headSha":"{sha}","workflowName":"Rust server","headBranch":"topics/card","status":"{status}","conclusion":"{conclusion}","url":"https://github.test/rust"}}]"#)
    }

    /// ci.yml is green; `rust` and `branch` are what the commit and its branch list besides.
    fn beside_green(rust: String, branch: String) -> Gh {
        let red = job("contract (with-bun)", "Tests", "completed");
        Gh::new(&[("--workflow ci.yml", run(SHA, "completed", "success")), ("--branch", branch), ("--commit", rust), ("run view 8", format!(r#"{{"jobs":[{red}]}}"#)), ("run rerun 8", String::new())])
    }

    fn reruns(gh: &Gh) -> usize {
        gh.asked().iter().filter(|line| line.contains("run rerun 8")).count()
    }

    #[test]
    fn a_green_of_ci_stands_only_with_the_rust_server_run_of_the_commit() {
        let listed = |conclusion: &str| beside_green(rust_run(conclusion, 1, SHA), rust_run(conclusion, 1, SHA));
        // Run again and waited for, also while GitHub still lists the old attempt.
        let (cancelled, shared) = (listed("cancelled"), SharedCommitCi::default());
        for _ in 0..2 {
            assert_eq!(shared.ask(&cancelled, "/r", SHA, true, Duration::ZERO), CommitCi::Running);
        }
        assert_eq!(reruns(&cancelled), 1);
        assert_eq!(fresh(&listed("failure")), CommitCi::Red { failed: vec!["contract (with-bun)".into()], url: Some("https://github.test/rust".into()) });
        assert_eq!(fresh(&listed("")), CommitCi::Running);
        assert_eq!(fresh(&listed("success")), CommitCi::Green);
        assert_eq!(fresh(&beside_green("[]".into(), "[]".into())), CommitCi::Green);
        // The list the waiting deliveries share asks the same.
        assert_eq!(SharedCommitCi::default().ask(&listed(""), "/r", SHA, false, Duration::from_secs(60)), CommitCi::Running);
    }

    #[test]
    fn a_cancelled_rust_run_is_run_again_once_and_only_on_the_tip_of_its_branch() {
        let twice = beside_green(rust_run("cancelled", 2, SHA), rust_run("cancelled", 2, SHA));
        let moved = beside_green(rust_run("cancelled", 1, SHA), rust_run("", 1, &"9".repeat(40)));
        for gh in [twice, moved] {
            assert_eq!(fresh(&gh), CommitCi::Absent);
            assert_eq!(reruns(&gh), 0, "{:?}", gh.asked());
        }
    }

    #[test]
    fn waiting_deliveries_share_one_list_and_each_commit_is_asked_alone_once() {
        let gh = Gh::new(&[("--commit", "[]".into()), ("--limit 100", run(&"2".repeat(40), "in_progress", ""))]);
        let (shared, long) = (SharedCommitCi::default(), Duration::from_secs(60));
        for _ in 0..3 {
            assert_eq!(shared.ask(&gh, "/r", SHA, false, long), CommitCi::Unlisted);
            assert_eq!(shared.ask(&gh, "/r", &"2".repeat(40), false, long), CommitCi::Running);
        }
        assert_eq!(gh.asked().len(), 2, "{:?}", gh.asked());
        // A list that is refused is not replaced by one question per commit.
        let down = Gh::default();
        assert_eq!(SharedCommitCi::default().ask(&down, "/r", SHA, false, long), CommitCi::Unread);
        assert_eq!(down.asked().len(), 1);
    }
}
