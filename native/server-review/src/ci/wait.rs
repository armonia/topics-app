//! The wait for the CI of a delivery: one push of the exact measured commit, one
//! draft pull request, one poll loop for every declared row.

use topics_server_core::work_branch;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde::Serialize;
use topics_server_core::js::now_ms;

use super::evidence::{is_rust_run, latest_ci_run, read_ci_evidence, row_kind, run_attempt, run_red_elsewhere, visual_runs, CiEvidence, JobsOfRun, RowKind, RUST_WORKFLOW, VISUAL_WORKFLOW};
use super::fail_log::red_log_rows;
use super::fault::{report_step_fault, CiStep, OnFault};
use super::github::{GithubJob, GithubPort, GithubRun, PullRequestRef, Pushed};
use super::js;
use super::rows::{ci_check_run, ci_not_measured, ci_skipped, contradicted_by_its_run, RowContext};
use super::supersede::{card_tag, reusable_pull_request, supersede_previous_delivery, Round};
use crate::ports::ci::{CheckRun, ChecksInterrupted, Contract, ReviewCheck, E2E_CI_CMD};

/// No verdict this long after the push is NOT MEASURED.
pub const CI_DEADLINE_MS: i64 = 60 * 60_000;
pub const CI_POLL_MS: i64 = 60_000;
/// Past this, a missing run asks whether the pull request conflicts.
pub const CI_NO_RUN_GRACE_MS: i64 = 5 * 60_000;
/// Failed reads in a row that end the wait, and the reads a rerun is granted.
pub const CI_API_ERRORS_MAX: u32 = 5;

const NEEDS_A_NEW_COMMIT: &str = "this same commit cannot be measured again, only a new commit can";
/// A delivery with nothing of its own is skipped: a legitimate outcome, not a defect.
const NO_OWN_COMMIT: &str = "no commit of its own beyond main: nothing to push, nothing for a CI run to measure. \
Either the work of this card is already in main, or it never touched the repo at all.";

#[async_trait]
pub trait Clock: Send + Sync {
    fn now(&self) -> i64;
    async fn sleep(&self, ms: i64);
}

pub struct SystemClock;

#[async_trait]
impl Clock for SystemClock {
    fn now(&self) -> i64 {
        now_ms()
    }
    async fn sleep(&self, ms: i64) {
        tokio::time::sleep(Duration::from_millis(ms.max(0) as u64)).await;
    }
}

/// The links of the wait, as soon as they exist.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CiWaitLinks {
    pub pr_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_url: Option<String>,
}

type OnWait = Arc<dyn Fn(CiWaitLinks) + Send + Sync>;

#[derive(Clone)]
pub struct AwaitCi {
    pub port: Arc<dyn GithubPort>,
    pub contract: Arc<dyn Contract>,
    pub clock: Arc<dyn Clock>,
    /// The server is stopping the checks (`reviewChecksStopping`).
    pub stopping: Arc<dyn Fn() -> bool + Send + Sync>,
    pub poll_ms: i64,
    pub deadline_ms: i64,
    pub no_run_grace_ms: i64,
    pub api_errors_max: u32,
    /// Called at most once per link.
    pub on_wait: Option<OnWait>,
}

impl AwaitCi {
    pub fn new(port: Arc<dyn GithubPort>, contract: Arc<dyn Contract>, stopping: Arc<dyn Fn() -> bool + Send + Sync>) -> Self {
        Self {
            port,
            contract,
            clock: Arc::new(SystemClock),
            stopping,
            poll_ms: CI_POLL_MS,
            deadline_ms: CI_DEADLINE_MS,
            no_run_grace_ms: CI_NO_RUN_GRACE_MS,
            api_errors_max: CI_API_ERRORS_MAX,
            on_wait: None,
        }
    }
}

#[derive(Clone, Default)]
pub struct CiInput {
    pub cwd: String,
    pub sha: String,
    pub task_id: String,
    pub checks: Vec<ReviewCheck>,
    /// The branch the checkout was planted on, used only when it has none itself.
    pub branch: Option<String>,
    pub on_fault: Option<Arc<OnFault>>,
}

struct Page {
    runs: Vec<GithubRun>,
    jobs: Vec<GithubJob>,
    extra: JobsOfRun,
}

/// An attempt our rerun has to beat before a read is conclusive again.
struct Awaited {
    workflow: Option<String>,
    attempt: i64,
}

/// What every row still open is told.
#[derive(Clone, Copy, Default)]
struct Why<'a> {
    repo: Option<&'a str>,
    pr_url: Option<&'a str>,
    run: Option<&'a GithubRun>,
    transient: bool,
}

struct Wait<'a> {
    deps: &'a AwaitCi,
    input: &'a CiInput,
    started_at: i64,
    /// One slot per declared check, in their order.
    settled: Vec<Option<CheckRun>>,
}

type Rows = Result<Vec<CheckRun>, ChecksInterrupted>;

/// Pushes the measured commit, opens or reuses the draft and waits for the
/// verdict of every row. One row per check, in the order given; an error only
/// when the server stops the checks.
pub async fn await_ci_evidence(input: &CiInput, deps: &AwaitCi) -> Rows {
    let wait = Wait { deps, input, started_at: deps.clock.now(), settled: vec![None; input.checks.len()] };
    wait.run().await
}

impl Wait<'_> {
    fn halt(&self) -> Result<(), ChecksInterrupted> {
        if (self.deps.stopping)() {
            Err(ChecksInterrupted)
        } else {
            Ok(())
        }
    }

    /// Slept in one-second slices, so a shutdown is noticed within a second.
    async fn pause(&self, ms: i64) -> Result<(), ChecksInterrupted> {
        let mut left = ms;
        while left > 0 {
            self.halt()?;
            self.deps.clock.sleep(left.min(1_000)).await;
            left -= 1_000;
        }
        self.halt()
    }

    fn elapsed(&self) -> i64 {
        self.deps.clock.now() - self.started_at
    }

    /// The rows already settled keep their verdict, the others get `other`.
    fn close(&self, other: impl Fn(&ReviewCheck) -> CheckRun) -> Rows {
        Ok(self.input.checks.iter().zip(&self.settled).map(|(c, done)| done.clone().unwrap_or_else(|| other(c))).collect())
    }

    fn not_measured(&self, reason: &str, why: Why) -> Rows {
        let ctx = RowContext { repo: why.repo, pr_url: why.pr_url, ms: self.elapsed() };
        self.close(|c| ci_not_measured(c, reason, &ctx, why.run, why.transient))
    }

    fn fault(&self, step: CiStep, reason: &str, transient: bool) -> Rows {
        report_step_fault(&self.input.task_id, &self.input.sha, step, reason, self.input.on_fault.as_deref());
        self.not_measured(reason, Why { transient, ..Why::default() })
    }

    /// Pushes to `branch`, over a remote head only when this branch had it: the
    /// refusal is the answer of the round.
    async fn push(&self, branch: &str) -> Result<(), Rows> {
        let (port, cwd, sha) = (&self.deps.port, &self.input.cwd, &self.input.sha);
        let stop = |reason: String| Err(self.not_measured(&reason, Why::default()));
        match port.push(cwd, sha, branch, None).await {
            Err(e) => return Err(self.fault(CiStep::Push, &format!("push failed: {e}"), true)),
            Ok(Pushed::Done) => return Ok(()),
            Ok(Pushed::NonFastForward) => {}
        }
        let head = match port.remote_head(cwd, branch).await {
            Ok(Some(head)) if !head.is_empty() => head,
            Ok(_) => return stop("push rejected and the remote head is unreadable".into()),
            Err(e) => return stop(format!("push rejected and the remote head is unreadable: {e}")),
        };
        match port.in_reflog(cwd, branch, &head).await {
            Err(e) => return stop(format!("push rejected and the branch reflog is unreadable: {e}")),
            Ok(false) => return stop(format!("the remote branch {branch} has commits this worktree never had ({}): left untouched", js::cut(&head, 8))),
            Ok(true) => {}
        }
        match port.push(cwd, sha, branch, Some(&head)).await {
            Ok(Pushed::Done) => Ok(()),
            Ok(Pushed::NonFastForward) => Err(self.fault(CiStep::Push, "push with lease failed", false)),
            Err(e) => Err(self.fault(CiStep::Push, &format!("push with lease failed: {e}"), false)),
        }
    }

    /// The pull request that measures this commit: the card's own one already
    /// open on it, or a new draft after the push.
    async fn pull_request(&self, repo: &str, branch: &str) -> Result<PullRequestRef, Rows> {
        let (port, CiInput { cwd, sha, task_id, .. }) = (&*self.deps.port, self.input);
        match reusable_pull_request(port, cwd, repo, task_id, sha).await {
            Err(e) => return Err(self.fault(CiStep::DraftPr, &format!("cannot look up this card's open pull requests: {e}"), true)),
            Ok(Some(open)) => return Ok(open.pr),
            Ok(None) => {}
        }
        self.push(branch).await?;
        let title = format!("board: {branch} {}", card_tag(task_id));
        let body = format!(
            "Draft opened by the Topics board for commit {} of card {}, to read the pull request CI (e2e jobs, unit tests). Not a request to merge: a person marks it ready when the card lands.",
            js::cut(sha, 8),
            js::cut(task_id, 8)
        );
        let pr = match port.draft_pull_request(cwd, repo, branch, &title, &body).await {
            Ok(pr) => pr,
            // No diff against the remote base: same outcome as no own commit.
            Err(e) if e.to_ascii_lowercase().contains("no commits between") => return Err(self.close(|c| ci_skipped(c, NO_OWN_COMMIT))),
            Err(e) => return Err(self.fault(CiStep::DraftPr, &format!("cannot open or find the draft pull request: {e}"), true)),
        };
        let base = work_branch::of(Path::new(cwd));
        let round = Round { cwd, repo, task_id, branch, base_branch: &base };
        supersede_previous_delivery(port, round, sha, &pr).await;
        // The request to regenerate the screenshots follows the card to its new pull request.
        let _ = port.carry_screenshot_label(cwd, repo, &card_tag(task_id), pr.number).await;
        Ok(pr)
    }

    fn tell(&self, pr: &PullRequestRef, run_url: Option<&str>) {
        if let Some(tell) = &self.deps.on_wait {
            tell(CiWaitLinks { pr_url: pr.url.clone(), run_url: run_url.map(str::to_string) });
        }
    }

    /// The runs of the commit and the jobs of every run a row reads.
    async fn read(&self, repo: &str) -> Result<Page, String> {
        let (port, sha) = (&self.deps.port, &self.input.sha);
        let runs = port.runs(repo, sha).await?;
        let jobs = match latest_ci_run(sha, &runs, None) {
            Some(run) => port.jobs(repo, run.id).await,
            None => Ok(Vec::new()),
        };
        let mut files: Vec<String> = Vec::new();
        let e2e = self.input.checks.iter().any(|c| js::trim(&c.cmd) == E2E_CI_CMD).then(|| VISUAL_WORKFLOW.to_string());
        for file in self.input.checks.iter().filter_map(|c| self.workflow(c)).chain(e2e).chain([RUST_WORKFLOW.to_string()]) {
            if !files.contains(&file) {
                files.push(file);
            }
        }
        let mut extra = JobsOfRun::new();
        let mut extra_error = None;
        for file in files {
            let others = if file == VISUAL_WORKFLOW { visual_runs(sha, &runs) } else { latest_ci_run(sha, &runs, Some(&file)).into_iter().collect() };
            for id in others.into_iter().map(|r| r.id).collect::<Vec<_>>() {
                match port.jobs(repo, id).await {
                    Ok(jobs) => drop(extra.insert(id, jobs)),
                    Err(e) => extra_error = Some(e),
                }
            }
        }
        let jobs = jobs?;
        match extra_error {
            Some(e) if !e.is_empty() => Err(e),
            _ => Ok(Page { runs, jobs, extra }),
        }
    }

    fn workflow(&self, check: &ReviewCheck) -> Option<String> {
        self.deps.contract.workflow(&check.cmd).filter(|f| !f.is_empty())
    }

    /// The run a row reads: ci.yml, the workflow its row names, or the Rust server
    /// run that holds it back.
    fn run_of<'p>(&self, page: &'p Page, row: usize) -> Option<&'p GithubRun> {
        if let Some(id) = self.read_row(page, row).run().filter(|r| is_rust_run(r)).map(|r| r.id) {
            return page.runs.iter().find(|r| r.id == id);
        }
        latest_ci_run(&self.input.sha, &page.runs, self.workflow(&self.input.checks[row]).as_deref())
    }

    fn read_row(&self, page: &Page, row: usize) -> CiEvidence {
        read_ci_evidence(&*self.deps.contract, &self.input.checks[row], &self.input.sha, &page.runs, &page.jobs, &page.extra)
    }

    async fn run(mut self) -> Rows {
        let deps = self.deps;
        let CiInput { cwd, sha, .. } = self.input;
        let port = &*deps.port;
        self.halt()?;
        let base = work_branch::of(Path::new(cwd));
        match port.own_commits(cwd, sha, &base).await {
            Err(e) => return self.not_measured(&format!("cannot count the commits beyond {base}: {e}"), Why { transient: true, ..Why::default() }),
            Ok(0) => return self.close(|c| ci_skipped(c, NO_OWN_COMMIT)),
            Ok(_) => {}
        }
        let here = port.branch(cwd).await;
        let branch = match here.as_ref().ok().filter(|b| !b.is_empty()).or(self.input.branch.as_ref().filter(|b| !b.is_empty())) {
            Some(branch) => branch.clone(),
            None => {
                let why = here.err().map(|e| format!(": {e}")).unwrap_or_default();
                return self.not_measured(&format!("the worktree is not on a branch{why}"), Why::default());
            }
        };
        let repo = match port.repo(cwd).await {
            Ok(repo) => repo,
            Err(e) => return self.not_measured(&e, Why::default()),
        };
        self.halt()?;
        let pr = match self.pull_request(&repo, &branch).await {
            Ok(pr) => pr,
            Err(rows) => return rows,
        };
        let why = Why { repo: Some(&repo), pr_url: Some(&pr.url), ..Why::default() };
        let pushed_at = deps.clock.now();
        self.tell(&pr, None);

        let mut told_run_url = String::new();
        let mut errors = 0;
        let mut conflict_probed = false;
        // One rerun per run, whatever the number of rows.
        let mut rerun_ids: Vec<i64> = Vec::new();
        let mut rerun_error = String::new();
        let mut awaited: Vec<Awaited> = Vec::new();
        let mut rerun_reads_left = 0;
        let mut last_run: Option<GithubRun> = None;
        loop {
            self.halt()?;
            let page = match self.read(&repo).await {
                Ok(page) => {
                    errors = 0;
                    Some(page)
                }
                Err(e) => {
                    errors += 1;
                    if errors >= deps.api_errors_max {
                        return self.not_measured(&format!("{errors} GitHub reads failed in a row: {e}"), Why { run: last_run.as_ref(), transient: true, ..why });
                    }
                    None
                }
            };
            let mut no_run = false;
            if let Some(page) = &page {
                let run = latest_ci_run(sha, &page.runs, None);
                if let Some(run) = run.filter(|r| r.html_url != told_run_url) {
                    told_run_url.clone_from(&run.html_url);
                    self.tell(&pr, Some(&run.html_url));
                }
                // `gh run rerun` answers when the request is accepted, not when the
                // new attempt is listed: a reread of the old attempt is no verdict.
                if !awaited.is_empty() {
                    let beaten = awaited.iter().all(|w| latest_ci_run(sha, &page.runs, w.workflow.as_deref()).is_some_and(|r| run_attempt(r) > w.attempt));
                    if beaten || rerun_reads_left == 0 {
                        awaited.clear();
                    } else {
                        rerun_reads_left -= 1;
                    }
                }
                if awaited.is_empty() {
                    let rows = 0..self.input.checks.len();
                    // Rows closed on an earlier poll without a verdict count too: the
                    // run may have ended since, and only then can it be run again.
                    let unmeasured: Vec<usize> = rows
                        .clone()
                        .filter(|i| match &self.settled[*i] {
                            Some(done) => done.not_measured == Some(true),
                            None => matches!(self.read_row(page, *i), CiEvidence::NotMeasured { .. }),
                        })
                        .collect();
                    // A red already measured is never run again: "retry until it passes" on a CI gate.
                    let red_already = rows.clone().any(|i| match &self.settled[i] {
                        Some(done) => !done.ok && done.not_measured != Some(true),
                        None => matches!(self.read_row(page, i), CiEvidence::Fail { .. }),
                    });
                    let mut targets: Vec<(&GithubRun, usize)> = Vec::new();
                    for i in &unmeasured {
                        if let Some(r) = self.run_of(page, *i).filter(|r| r.status == "completed" && !rerun_ids.contains(&r.id)) {
                            if !targets.iter().any(|(t, _)| t.id == r.id) {
                                targets.push((r, *i));
                            }
                        }
                    }
                    if !targets.is_empty() && !red_already {
                        rerun_ids.extend(targets.iter().map(|(r, _)| r.id));
                        // Read again from here: by the new attempt, or by `dead_end`.
                        for done in &mut self.settled {
                            if done.as_ref().is_some_and(|r| r.not_measured == Some(true)) {
                                *done = None;
                            }
                        }
                        // The attempt number is where a spent rerun is written: it
                        // survives a restart of this server, a local flag does not.
                        for (target, row) in targets.into_iter().filter(|(t, _)| run_attempt(t) == 1) {
                            match port.rerun(&repo, target.id).await {
                                Ok(()) => {
                                    let workflow = if is_rust_run(target) { Some(RUST_WORKFLOW.to_string()) } else { self.workflow(&self.input.checks[row]) };
                                    awaited.push(Awaited { workflow, attempt: run_attempt(target) });
                                }
                                Err(e) => rerun_error = e,
                            }
                        }
                        if !awaited.is_empty() {
                            rerun_reads_left = deps.api_errors_max;
                            self.pause(deps.poll_ms).await?;
                            continue;
                        }
                    }
                    let open: Vec<usize> = rows.filter(|i| self.settled[*i].is_none()).collect();
                    for i in open {
                        let mut outcome = self.read_row(page, i);
                        if let CiEvidence::Pending { run } = outcome {
                            no_run |= run.is_none();
                            last_run = run;
                            continue;
                        }
                        if let CiEvidence::NotMeasured { reason, .. } = &mut outcome {
                            if self.run_of(page, i).is_some_and(|r| rerun_ids.contains(&r.id)) {
                                let how = if rerun_error.is_empty() { "it was re-run once and still has no verdict".to_string() } else { format!("asking GitHub to re-run it failed ({rerun_error})") };
                                *reason = format!("{reason}; {how}: {NEEDS_A_NEW_COMMIT}");
                            }
                        }
                        let check = &self.input.checks[i];
                        let ctx = RowContext { repo: Some(&repo), pr_url: Some(&pr.url), ms: self.elapsed() };
                        let log = if row_kind(&*deps.contract, check) == RowKind::Unit { red_log_rows(port, &repo, &outcome).await } else { Vec::new() };
                        self.settled[i] = ci_check_run(&*deps.contract, check, &outcome, &ctx, &log);
                    }
                    // One red ends the round, like the local commands.
                    if let Some(red) = self.settled.iter().flatten().find(|r| !r.ok && r.not_measured != Some(true)) {
                        let reason = format!("the round stopped at the first red ({}), so this row was not waited for", red.name);
                        return self.not_measured(&reason, Why { run: run.or(last_run.as_ref()), ..why });
                    }
                    // A row without a verdict is not final while its run is still going.
                    let may_still_rerun = unmeasured.iter().any(|i| self.run_of(page, *i).is_some_and(|r| r.status != "completed"));
                    if self.settled.iter().all(Option::is_some) && !may_still_rerun {
                        let rows: Vec<CheckRun> = self.settled.into_iter().flatten().collect();
                        return Ok(match rows.iter().all(|r| r.ok).then(|| red_run(run, page)).flatten() {
                            Some(why) => rows.into_iter().map(|r| contradicted_by_its_run(r, &why)).collect(),
                            None => rows,
                        });
                    }
                }
            }
            let waited = deps.clock.now() - pushed_at;
            if no_run && !conflict_probed && waited >= deps.no_run_grace_ms {
                // Only a conclusive answer spends the probe: UNKNOWN is asked again.
                match port.merge_state(&repo, pr.number).await.as_deref() {
                    Ok("CONFLICTING") => return self.not_measured("the pull request conflicts with main, so no CI run starts", why),
                    Ok("MERGEABLE") => conflict_probed = true,
                    _ => {}
                }
            }
            if waited >= deps.deadline_ms {
                let reason = format!("no CI verdict {} minutes after the push", js::round(deps.deadline_ms as f64 / 60_000.0));
                return self.not_measured(&reason, Why { run: last_run.as_ref(), transient: true, ..why });
            }
            self.pause(deps.poll_ms).await?;
        }
    }
}

/// A card does not say green on a commit whose CI is red: every run a row read
/// counts, not only the one of ci.yml.
fn red_run(run: Option<&GithubRun>, page: &Page) -> Option<String> {
    run_red_elsewhere(run, &page.jobs).or_else(|| {
        page.runs.iter().filter(|r| !run.is_some_and(|run| std::ptr::eq(run, *r))).find_map(|other| run_red_elsewhere(Some(other), page.extra.get(&other.id)?))
    })
}
