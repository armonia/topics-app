//! What the merge queue already knows about the card being approved.
//!
//! Did the newest merge group with a verdict go red on the code, and does the
//! pull request still carry what that group tested? The CONTENT is compared,
//! never the head sha: a realign changes the sha and fixes nothing. GitHub silent
//! or unreadable never holds an approval: the queue still tests before main moves.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use super::gh::{said, spawn};
use super::merge_queue_ejection::{
    classify_ejection, failed_log, is_summary, pull_request_files, together, EjectionVerdict,
};
use super::merge_queue_graphql::{group_commit, parse, Jobs};
use super::text::{encode_component, nullable, pattern};
use crate::ports::{GithubJob, Got, Runner};

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct FailedTest {
    pub file: String,
    pub title: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MergeGroupRed {
    pub pr: u64,
    pub url: String,
    pub job: String,
    pub step: String,
    /// Empty when the logs name no test (a typecheck, a gate).
    pub tests: Vec<FailedTest>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalCi {
    pub red: Option<MergeGroupRed>,
    /// The pull request touches `client/src` and its own CI skipped the e2e.
    pub e2e_skipped_pr: Option<u64>,
}

macro_rules! test_file {
    () => {
        r"(?:[0-9A-Za-z_.@-]+/)+[0-9A-Za-z_.@-]+\.(?:test|spec)\.[cm]?[tj]sx?"
    };
}
macro_rules! space {
    () => {
        r"[\s\x{FEFF}]"
    };
}
macro_rules! any {
    () => {
        r"[^\n\r\x{2028}\x{2029}]"
    };
}

/// A line of `gh run view --log-failed`: job, step, timestamp, then the message.
static LOG_PREFIX: LazyLock<Regex> = LazyLock::new(|| {
    pattern(r"^(?:[^\t]*\t[^\t]*\t)?\x{FEFF}?(?:[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z ?)?")
});
static PROCESS: LazyLock<Regex> = LazyLock::new(|| pattern(r"^\[p[0-9]+\] "));
static SUMMARY_HEAD: LazyLock<Regex> = LazyLock::new(|| {
    pattern(concat!(
        "^",
        space!(),
        r"*[0-9]+ (failed|flaky|passed|skipped|interrupted|did not run)(?-u:\b)"
    ))
});
static SUMMARY_ENTRY: LazyLock<Regex> = LazyLock::new(|| {
    pattern(concat!(
        "^",
        space!(),
        r"+\[[0-9A-Za-z_-]+\] › (",
        test_file!(),
        r"):[0-9]+:[0-9]+ › (",
        any!(),
        "*?)",
        space!(),
        "*$"
    ))
});
static UNIT_FAILURE: LazyLock<Regex> = LazyLock::new(|| {
    pattern(concat!(
        "✗",
        space!(),
        "+(",
        test_file!(),
        ") › (",
        any!(),
        "*?)",
        space!(),
        "*$"
    ))
});
static ANY_MARK: LazyLock<Regex> =
    LazyLock::new(|| pattern(concat!("[✗✘]", space!(), any!(), "*?(", test_file!(), ")")));
static TITLE_RULE: LazyLock<Regex> = LazyLock::new(|| pattern(concat!(r"(?:", space!(), "|─)+$")));

fn add<T: PartialEq>(list: &mut Vec<T>, item: T) {
    if !list.contains(&item) {
        list.push(item);
    }
}

/// The failed tests a job log names. Playwright's closing "N failed" block is the list that
/// counts (a ✘ line may be a retry that later passed); a log cut before it falls back to
/// every marked file.
pub fn failed_tests_of(log: &str) -> Vec<FailedTest> {
    let mut found: Vec<FailedTest> = Vec::new();
    let mut marked: Vec<String> = Vec::new();
    // Two Playwright processes share a shard's log, each line tagged `[p1]`/`[p2]`.
    let mut section: HashMap<String, String> = HashMap::new();
    for line in log.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let line = line
            .get(LOG_PREFIX.find(line).map_or(0, |m| m.end())..)
            .unwrap_or(line);
        let process = PROCESS.find(line).map_or("", |m| m.as_str());
        let body = line.get(process.len()..).unwrap_or(line);
        let group = |c: &regex::Captures<'_>, at: usize| {
            c.get(at)
                .map_or_else(String::new, |m| m.as_str().to_string())
        };
        if let Some(head) = SUMMARY_HEAD.captures(body) {
            section.insert(process.into(), group(&head, 1));
            continue;
        }
        if let (Some(entry), Some(kind)) = (SUMMARY_ENTRY.captures(body), section.get(process)) {
            if kind == "failed" {
                let title = TITLE_RULE.replace(&group(&entry, 2), "").into_owned();
                add(
                    &mut found,
                    FailedTest {
                        file: group(&entry, 1),
                        title: Some(title),
                    },
                );
            }
            continue;
        }
        section.remove(process);
        if let Some(unit) = UNIT_FAILURE.captures(body) {
            add(
                &mut found,
                FailedTest {
                    file: group(&unit, 1),
                    title: Some(group(&unit, 2)),
                },
            );
        }
        if let Some(mark) = ANY_MARK.captures(body) {
            add(&mut marked, group(&mark, 1));
        }
    }
    if found.is_empty() {
        marked
            .into_iter()
            .map(|file| FailedTest { file, title: None })
            .collect()
    } else {
        found
    }
}

#[derive(Clone, Default, Deserialize)]
#[serde(default)]
struct Run {
    id: u64,
    #[serde(deserialize_with = "nullable")]
    html_url: String,
    #[serde(deserialize_with = "nullable")]
    head_sha: String,
    #[serde(deserialize_with = "nullable")]
    head_branch: String,
    conclusion: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Runs {
    workflow_runs: Vec<Run>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct ComparedFile {
    filename: String,
    previous_filename: Option<String>,
    #[serde(deserialize_with = "nullable")]
    status: String,
    #[serde(deserialize_with = "nullable")]
    sha: String,
    patch: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Compared {
    #[serde(deserialize_with = "nullable")]
    status: String,
    files: Vec<ComparedFile>,
}

#[derive(Deserialize)]
struct Ref {
    #[serde(rename = "ref")]
    name: String,
}

#[derive(Deserialize)]
struct Head {
    sha: String,
}

#[derive(Deserialize)]
struct Pull {
    number: u64,
    created_at: String,
    base: Ref,
    head: Head,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Check {
    #[serde(deserialize_with = "nullable")]
    name: String,
    conclusion: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Checks {
    check_runs: Vec<Check>,
}

/// What the newest merge group with a verdict tested, and why it fell.
struct FallenGroup {
    red: MergeGroupRed,
    base: String,
    head: String,
}

/// Pages of 100 merge_group runs read, newest first, before giving up.
const RUN_PAGES: usize = 10;
/// The compare API lists at most this many files: at the cap the content cannot be compared.
const COMPARE_FILE_CAP: usize = 300;

/// Can a change of `path` turn the red green? A red that names tests is not cured by documents,
/// by other tests or by the gate scripts; a red that names none may be cured by any of them.
fn can_cure(path: &str, tests: &[FailedTest]) -> bool {
    if tests.iter().any(|t| t.file == path) {
        return true;
    }
    // Rewritten by every branch that touches the workflows, as main moves.
    if path == ".github/ci-queue-changes.txt" {
        return false;
    }
    if tests.is_empty() {
        return true;
    }
    static NOT_CODE: LazyLock<Regex> =
        LazyLock::new(|| pattern(r"\.md$|^(?:docs|openspec)/|\.(?:test|spec)\.[cm]?[tj]sx?$"));
    if NOT_CODE.is_match(path) {
        return false;
    }
    !path.starts_with("scripts/") || tests.iter().any(|t| t.file.starts_with("scripts/"))
}

/// One changed file, as far as the red is concerned.
#[derive(PartialEq, Eq)]
struct Change {
    file: String,
    before: String,
    status: String,
    /// The added and removed lines; the blob when GitHub sends no patch.
    content: Result<Vec<String>, String>,
}

struct Reader<'a> {
    runner: &'a dyn Runner,
    cwd: &'a str,
    repo: &'a str,
}

impl Reader<'_> {
    fn json<T: DeserializeOwned>(&self, path: &str) -> Got<T> {
        let path = format!("repos/{}/{path}", self.repo);
        let out = spawn(self.runner, &["gh", "api", &path], self.cwd);
        if out.code != 0 {
            return Err(format!(
                "gh api {path} exited {}: {}",
                out.code,
                said(&out, 200)
            ));
        }
        parse(&out.stdout)
    }

    /// The names of the failed tests, from the logs of every job the red is the code's in.
    fn red_of(&self, pr: u64, run: &Run, jobs: &[GithubJob]) -> Option<MergeGroupRed> {
        let EjectionVerdict::Own { job, step } = classify_ejection(jobs, None) else {
            return None;
        };
        // The summary jobs name no test: their logs are not worth a download.
        let own = |j: &GithubJob| {
            matches!(
                classify_ejection(std::slice::from_ref(j), None),
                EjectionVerdict::Own { .. }
            )
        };
        let mut red: Vec<&GithubJob> = jobs
            .iter()
            .filter(|j| {
                j.conclusion.as_deref() == Some("failure") && !is_summary(&j.name) && own(j)
            })
            .collect();
        if red.is_empty() {
            red.push(&job);
        }
        let logs = together(&red, |j| {
            failed_log(self.runner, self.cwd, self.repo, j.id)
                .map(|l| failed_tests_of(&l))
                .unwrap_or_default()
        });
        let named = red
            .iter()
            .zip(&logs)
            .find(|(_, tests)| !tests.is_empty())
            .map_or(&job, |(j, _)| *j);
        let failed = named
            .steps
            .iter()
            .flatten()
            .find(|s| s.conclusion.as_deref() == Some("failure"))
            .map(|s| s.name.clone());
        let mut tests = Vec::new();
        for test in logs.into_iter().flatten() {
            add(&mut tests, test);
        }
        Some(MergeGroupRed {
            pr,
            url: run.html_url.clone(),
            job: named.name.clone(),
            step: failed.unwrap_or(step),
            tests,
        })
    }

    /// The newest merge group of `pr` since `since` that says something about the code.
    fn merge_group_red(&self, pr: u64, since: &str) -> Got<Option<FallenGroup>> {
        // The queue names the ref after the commit the group was built on.
        let base = |branch: &str| {
            let rest = branch
                .strip_prefix("gh-readonly-queue/")
                .filter(|r| !r.starts_with("/pr-"))?;
            group_commit(rest, pr).map(str::to_string)
        };
        let mut carried: Vec<Run> = Vec::new();
        for page in 1..=RUN_PAGES {
            let created = encode_component(&format!(">={since}"));
            let all: Runs = self.json(&format!(
                "actions/runs?event=merge_group&created={created}&per_page=100&page={page}"
            ))?;
            let last = all.workflow_runs.len() < 100;
            let mut groups: Vec<Vec<Run>> = Vec::new();
            for run in carried.drain(..).chain(
                all.workflow_runs
                    .into_iter()
                    .filter(|r| base(&r.head_branch).is_some()),
            ) {
                match groups.iter_mut().find(|g| {
                    g.first()
                        .is_some_and(|first| first.head_branch == run.head_branch)
                }) {
                    Some(group) => group.push(run),
                    None => groups.push(vec![run]),
                }
            }
            // A group's runs may straddle two pages: hold the oldest one until the next is read.
            if !last {
                carried = groups.pop().unwrap_or_default();
            }
            for runs in &groups {
                let mut fallen = runs
                    .iter()
                    .filter(|r| r.conclusion.as_deref() != Some("success"))
                    .peekable();
                if fallen.peek().is_none() {
                    return Ok(None);
                }
                for run in fallen {
                    let jobs: Jobs =
                        self.json(&format!("actions/runs/{}/jobs?per_page=100", run.id))?;
                    if let Some(red) = self.red_of(pr, run, &jobs.jobs) {
                        return Ok(Some(FallenGroup {
                            red,
                            base: base(&run.head_branch).unwrap_or_default(),
                            head: run.head_sha.clone(),
                        }));
                    }
                }
            }
            if last {
                return Ok(None);
            }
        }
        Ok(None)
    }

    /// What `base...head` changes, among the files that can cure the red. Only the added and
    /// removed lines count: hunk headers and context move when main does.
    fn content_of(&self, base: &str, head: &str, tests: &[FailedTest]) -> Got<Vec<Change>> {
        let compared: Compared = self.json(&format!("compare/{base}...{head}"))?;
        if compared.files.len() >= COMPARE_FILE_CAP {
            return Err(format!(
                "{base}...{head} touches {COMPARE_FILE_CAP} files or more"
            ));
        }
        let mut changes: Vec<Change> = compared
            .files
            .into_iter()
            .filter(|f| {
                can_cure(&f.filename, tests)
                    || f.previous_filename
                        .as_deref()
                        .is_some_and(|p| !p.is_empty() && can_cure(p, tests))
            })
            .map(|f| Change {
                content: match f.patch {
                    Some(patch) => Ok(patch
                        .split('\n')
                        .filter(|l| l.starts_with(['+', '-']))
                        .map(str::to_string)
                        .collect()),
                    None => Err(f.sha),
                },
                file: f.filename,
                before: f.previous_filename.unwrap_or_default(),
                status: f.status,
            })
            .collect();
        // By name only, and stable: a file listed twice keeps its order, as in Bun.
        changes.sort_by(|a, b| a.file.cmp(&b.file));
        Ok(changes)
    }

    /// The red of the newest group, when the pull request has not changed in anything that could cure it.
    fn standing_red(&self, pull: &Pull) -> Got<Option<MergeGroupRed>> {
        let Some(fallen) = self.merge_group_red(pull.number, &pull.created_at)? else {
            return Ok(None);
        };
        let tested = self.content_of(&fallen.base, &fallen.head, &fallen.red.tests)?;
        let now = self.content_of(&pull.base.name, &pull.head.sha, &fallen.red.tests)?;
        Ok((tested == now).then_some(fallen.red))
    }

    fn skipped_e2e_on_client(&self, pull: &Pull) -> Got<bool> {
        let checks: Checks = self.json(&format!(
            "commits/{}/check-runs?per_page=100",
            pull.head.sha
        ))?;
        let is_e2e =
            |name: &str| name == "e2e" || (name.starts_with("e2e (") && name.ends_with(')'));
        let mut e2e = checks
            .check_runs
            .iter()
            .filter(|c| is_e2e(&c.name))
            .peekable();
        if e2e.peek().is_none() || !e2e.all(|c| c.conclusion.as_deref() == Some("skipped")) {
            return Ok(false);
        }
        Ok(
            pull_request_files(self.runner, self.cwd, self.repo, pull.number)?
                .iter()
                .any(|f| f.starts_with("client/src/")),
        )
    }
}

/// The facts for an approval of `branch`, whose delivered commit is `commit`. A commit the pull
/// request's head does not contain is new work the queue has not seen.
pub fn read_approval_ci(
    runner: &dyn Runner,
    repo_of: &dyn Fn(&str) -> Got<String>,
    cwd: &str,
    branch: &str,
    commit: Option<&str>,
) -> ApprovalCi {
    let mut facts = ApprovalCi::default();
    let warn =
        |what: &str, why: String| eprintln!("[review] {what} unreadable for {branch}: {why}");
    // A checkout with no GitHub origin is an answer, not a warning.
    let Ok(repo) = repo_of(cwd) else { return facts };
    let reader = Reader {
        runner,
        cwd,
        repo: &repo,
    };
    let owner = repo.split('/').next().unwrap_or("");
    let query = format!(
        "pulls?state=open&head={}&per_page=1",
        encode_component(&format!("{owner}:{branch}"))
    );
    let open: Vec<Pull> = match reader.json(&query) {
        Ok(open) => open,
        Err(why) => {
            warn("the pull request", why);
            return facts;
        }
    };
    let Some(pull) = open.first() else {
        return facts;
    };
    if let Some(commit) = commit.filter(|c| !c.is_empty() && !pull.head.sha.starts_with(*c)) {
        match reader.json::<Compared>(&format!("compare/{commit}...{}", pull.head.sha)) {
            Ok(compared) if matches!(compared.status.as_str(), "ahead" | "identical") => {}
            Ok(_) => return facts,
            Err(why) => {
                warn("the delivered commit", why);
                return facts;
            }
        }
    }
    match reader.standing_red(pull) {
        Ok(red) => facts.red = red,
        Err(why) => warn("the merge groups", why),
    }
    match reader.skipped_e2e_on_client(pull) {
        Ok(true) => facts.e2e_skipped_pr = Some(pull.number),
        Ok(false) => {}
        Err(why) => warn("the pull request checks", why),
    }
    facts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_red_that_names_tests_is_not_cured_by_documents_or_other_tests() {
        let red = [FailedTest {
            file: "tests/e2e/a.spec.ts".into(),
            title: None,
        }];
        assert!(can_cure("tests/e2e/a.spec.ts", &red));
        assert!(can_cure("client/src/a.tsx", &red));
        for path in [
            "docs/a.html",
            "README.md",
            "tests/e2e/b.spec.ts",
            "scripts/check.ts",
            ".github/ci-queue-changes.txt",
        ] {
            assert!(!can_cure(path, &red), "{path}");
        }
        assert!(can_cure("docs/a.html", &[]));
    }

    #[test]
    fn the_closing_block_of_playwright_wins_over_the_marks() {
        let log = "j\ts\t2026-12-22T10:00:00.1Z  ✘ 1 [chrome] › tests/e2e/a.spec.ts:1:1 › retried\n  1 failed\n    [chrome] › tests/e2e/b.spec.ts:3:5 › falls ─────\n  2 flaky\n    [chrome] › tests/e2e/a.spec.ts:1:1 › retried\n";
        assert_eq!(
            failed_tests_of(log),
            [FailedTest {
                file: "tests/e2e/b.spec.ts".into(),
                title: Some("falls".into())
            }]
        );
    }
}
