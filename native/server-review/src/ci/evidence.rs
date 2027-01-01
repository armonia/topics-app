//! The e2e, unit and static-check evidence of a delivery, read from the runs and
//! jobs GitHub lists for its commit.
//!
//! Green only when the jobs a row reads concluded `success`, red on a
//! `failure`; anything else is NOT MEASURED, never a pass.

use std::collections::HashMap;

use serde::Serialize;

use super::github::{GithubJob, GithubRun, GithubStep};
use super::js;
use crate::ports::ci::{Contract, ReviewCheck, E2E_CI_CMD, GATES_CI_CMD, UNIT_CI_CMD};

pub const CI_CONFIG_PATH: &str = ".github/workflows/ci.yml";
/// The workflow of the visual screens: its jobs are not in ci.yml.
pub const VISUAL_WORKFLOW: &str = "visual.yml";
/// The workflow that builds and tests the Rust server; ci.yml runs neither.
pub const RUST_WORKFLOW: &str = "server-rs.yml";
/// The job of ci.yml that runs the specs a pull request touched.
pub const PR_SCREENS_JOB: &str = "e2e screens (pull request)";
pub const UNIT_JOB: &str = "check";
pub const UNIT_STEP: &str = "Unit + integration tests";
pub const GATES_JOB: &str = "gates";
pub const GATES_STEPS: [&str; 3] = [
    "Typecheck (client + server ratchet + e2e)",
    "Lint client + relay worker + server (eslint)",
    "Static guard rails (any in 6 ratcheted files / NUL / unreferenced code (an import from a test counts as a use) / eslint-disable / test skip / long dash / bloat / UI language / E2E sleeps)",
];
pub const E2E_DEFERRED_TO_QUEUE: &str = "the pull request CI runs no e2e: the merge group runs the whole e2e suite before main moves";
const PREPARE_JOB: &str = "prepare-e2e";
/// The first job of ci.yml: the shards can only be skipped on purpose once it answered.
const CHANGES_JOB: &str = "changes";
/// The jobs whose red stops the e2e shards of a pull request, besides `check`
/// (see `stopped_by_a_red`); `unit` is the job of the runs made before `check`
/// ran the unit suite itself.
const SHARD_STOPPERS: [&str; 2] = ["unit", "gates"];
const TOUCHED_STEP: &str = "E2E dei file toccati (pull request, per gli scatti)";
const TOUCHED_WARN_STEP: &str = "Warn on a red touched spec";
const CANCELLED: &str = "the latest CI run for this commit was cancelled or superseded";
const NO_CONCLUSION: &str = "without a conclusion";

/// The jobs of each run that is not the one of ci.yml, by run id.
pub type JobsOfRun = HashMap<i64, Vec<GithubJob>>;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum CiEvidence {
    Pending {
        run: Option<GithubRun>,
    },
    Pass {
        run: GithubRun,
        jobs: Vec<GithubJob>,
    },
    Fail {
        run: GithubRun,
        jobs: Vec<GithubJob>,
        failed: Vec<GithubJob>,
        #[serde(skip_serializing_if = "Option::is_none")]
        red_elsewhere: Option<String>,
    },
    NotMeasured {
        run: Option<GithubRun>,
        reason: String,
    },
    /// The pull request left every e2e job to the merge group on purpose.
    Deferred {
        run: GithubRun,
        reason: String,
    },
}

impl CiEvidence {
    /// The run this outcome was read from.
    pub(super) fn run(&self) -> Option<&GithubRun> {
        match self {
            Self::Pending { run } | Self::NotMeasured { run, .. } => run.as_ref(),
            Self::Pass { run, .. } | Self::Fail { run, .. } | Self::Deferred { run, .. } => Some(run),
        }
    }
    fn pending(run: &GithubRun) -> Self {
        Self::Pending { run: Some(run.clone()) }
    }
    fn unmeasured(run: &GithubRun, reason: impl Into<String>) -> Self {
        Self::NotMeasured { run: Some(run.clone()), reason: reason.into() }
    }
    fn pass(run: &GithubRun, jobs: Vec<GithubJob>) -> Self {
        Self::Pass { run: run.clone(), jobs }
    }
    fn fail(run: &GithubRun, jobs: Vec<GithubJob>, failed: Vec<GithubJob>) -> Self {
        Self::Fail { run: run.clone(), jobs, failed, red_elsewhere: None }
    }
}

fn ended(conclusion: &Option<String>) -> &str {
    conclusion.as_deref().unwrap_or(NO_CONCLUSION)
}

fn is(conclusion: &Option<String>, what: &str) -> bool {
    conclusion.as_deref() == Some(what)
}

fn over(status: &str) -> bool {
    status == "completed"
}

fn named<'a>(jobs: &'a [GithubJob], name: &str) -> Option<&'a GithubJob> {
    jobs.iter().find(|j| j.name == name)
}

/// `e2e` or `e2e (N)`.
fn is_e2e_job(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("e2e") else { return false };
    rest.is_empty() || rest.strip_prefix(" (").and_then(|r| r.strip_suffix(')')).is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// Which attempt of a run this is, 1 when GitHub does not say: the only trace of
/// a rerun that survives a restart of the server.
pub fn run_attempt(run: &GithubRun) -> i64 {
    let n = run.run_attempt.trunc();
    if n.is_finite() && n >= 1.0 {
        n as i64
    } else {
        1
    }
}

fn of_workflow(run: &GithubRun, sha: &str, config: &str) -> bool {
    run.head_sha == sha && run.event == "pull_request" && (run.path == config || run.path.strip_prefix(config).is_some_and(|rest| rest.starts_with('@')))
}

/// The run whose verdict counts: this workflow (`ci.yml` by default),
/// `pull_request`, this very commit, highest id.
pub fn latest_ci_run<'a>(sha: &str, runs: &'a [GithubRun], workflow: Option<&str>) -> Option<&'a GithubRun> {
    let config = workflow.filter(|w| !w.is_empty()).map_or_else(|| CI_CONFIG_PATH.to_string(), |w| format!(".github/workflows/{w}"));
    runs.iter().filter(|r| of_workflow(r, sha, &config)).reduce(|best, r| if r.id > best.id { r } else { best })
}

/// Every pull request run of the visual workflow for `sha`, newest first.
pub fn visual_runs<'a>(sha: &str, runs: &'a [GithubRun]) -> Vec<&'a GithubRun> {
    let config = format!(".github/workflows/{VISUAL_WORKFLOW}");
    let mut mine: Vec<_> = runs.iter().filter(|r| of_workflow(r, sha, &config)).collect();
    mine.sort_by_key(|r| std::cmp::Reverse(r.id));
    mine
}

// The answer that stops a reader IS its result: returned once, never kept as an error.
#[allow(clippy::result_large_err)]
/// The run a reader looks at, or the answer when there is nothing to read in it.
fn readable<'a>(sha: &str, runs: &'a [GithubRun], workflow: Option<&str>) -> Result<&'a GithubRun, CiEvidence> {
    let run = latest_ci_run(sha, runs, workflow).ok_or(CiEvidence::Pending { run: None })?;
    if over(&run.status) && is(&run.conclusion, "cancelled") {
        return Err(CiEvidence::unmeasured(run, CANCELLED));
    }
    Ok(run)
}

/// The job is not listed: still to come, or the run finished `without` it.
fn absent(run: &GithubRun, without: String) -> CiEvidence {
    if over(&run.status) {
        CiEvidence::unmeasured(run, without)
    } else {
        CiEvidence::pending(run)
    }
}

/// The screens job when the specs the card touched ended red on it: its red step
/// is a warning there, never the job's verdict.
fn red_touched_specs(jobs: &[GithubJob]) -> Option<&GithubJob> {
    let done = |s: &GithubStep, name: &str, conclusion: &str| s.name == name && over(&s.status) && is(&s.conclusion, conclusion);
    named(jobs, PR_SCREENS_JOB).filter(|j| j.steps.iter().any(|s| done(s, TOUCHED_STEP, "failure") || done(s, TOUCHED_WARN_STEP, "success")))
}

/// The `check` that runs the unit suite itself has its own preparation; the one that
/// only added up `unit` and `gates`, still on branches made before, has none.
pub(super) fn runs_the_suite(job: &GithubJob) -> bool {
    job.name == UNIT_JOB && job.steps.iter().any(|s| s.name == "Preparation done")
}

/// A red that `scripts/e2e-stop-on-red.sh` stops the shards for: `gates`, or the
/// unit step of the `check` that runs the suite.
fn stopped_by_a_red(jobs: &[GithubJob]) -> bool {
    let unit_step_red = |j: &GithubJob| j.steps.iter().any(|s| s.name == UNIT_STEP && is(&s.conclusion, "failure"));
    jobs.iter().any(|j| SHARD_STOPPERS.contains(&j.name.as_str()) && is(&j.conclusion, "failure"))
        || named(jobs, UNIT_JOB).is_some_and(|c| runs_the_suite(c) && is(&c.conclusion, "failure") && unit_step_red(c))
}

/// The e2e outcome of `sha`, from the jobs of its latest run.
pub fn read_e2e_evidence(sha: &str, runs: &[GithubRun], jobs: &[GithubJob]) -> CiEvidence {
    let run = match readable(sha, runs, None) {
        Ok(run) => run,
        Err(answer) => return answer,
    };
    // A pull request skips `prepare-e2e`: only a real failure means the shards could not start.
    if let Some(prepare) = named(jobs, PREPARE_JOB).filter(|p| over(&p.status) && !is(&p.conclusion, "success") && !is(&p.conclusion, "skipped")) {
        return CiEvidence::unmeasured(run, format!("{PREPARE_JOB} concluded {}: the e2e shards did not run", ended(&prepare.conclusion)));
    }
    let e2e: Vec<GithubJob> = jobs.iter().filter(|j| is_e2e_job(&j.name)).cloned().collect();
    if e2e.is_empty() {
        return absent(run, "the CI run finished without any e2e job".into());
    }
    let changed = named(jobs, CHANGES_JOB).is_some_and(|c| is(&c.conclusion, "success"));
    if changed && e2e.iter().all(|j| over(&j.status) && is(&j.conclusion, "skipped")) {
        // The whole suite is the queue's, but a red touched spec stops the delivery here.
        if named(jobs, PR_SCREENS_JOB).is_some_and(|s| !over(&s.status)) {
            return CiEvidence::pending(run);
        }
        return match red_touched_specs(jobs) {
            Some(red) => CiEvidence::fail(run, vec![red.clone()], vec![red.clone()]),
            None => CiEvidence::Deferred { run: run.clone(), reason: E2E_DEFERRED_TO_QUEUE.into() },
        };
    }
    if !e2e.iter().all(|j| over(&j.status)) {
        return CiEvidence::pending(run);
    }
    let failed: Vec<GithubJob> = e2e.iter().filter(|j| is(&j.conclusion, "failure")).cloned().collect();
    if !failed.is_empty() {
        // The shards of a pull request stop themselves when `check` or `gates` is
        // red: the row waits for `check`, then points at the job that is red.
        if !stopped_by_a_red(jobs) {
            return CiEvidence::fail(run, e2e, failed);
        }
        if !over(&run.status) && !named(jobs, UNIT_JOB).is_some_and(|c| over(&c.status)) {
            return CiEvidence::pending(run);
        }
        let others: Vec<GithubJob> = jobs.iter().filter(|j| !is_e2e_job(&j.name)).cloned().collect();
        return CiEvidence::Fail { run: run.clone(), jobs: e2e, failed, red_elsewhere: run_red_elsewhere(Some(run), &others) };
    }
    let odd: Vec<String> = e2e.iter().filter(|j| !is(&j.conclusion, "success")).map(|j| format!("{} {}", j.name, j.conclusion.as_deref().unwrap_or("none"))).collect();
    if odd.is_empty() {
        CiEvidence::pass(run, e2e)
    } else {
        CiEvidence::unmeasured(run, format!("e2e jobs without a verdict: {}", odd.join(", ")))
    }
}

/// The unit outcome of `sha`: one step of the job `check`, read as soon as it completes.
pub fn read_unit_evidence(sha: &str, runs: &[GithubRun], jobs: &[GithubJob]) -> CiEvidence {
    let run = match readable(sha, runs, None) {
        Ok(run) => run,
        Err(answer) => return answer,
    };
    let Some(job) = named(jobs, UNIT_JOB) else { return absent(run, format!("the CI run finished without the {UNIT_JOB} job")) };
    let step = job.steps.iter().find(|s| s.name == UNIT_STEP);
    if let Some(step) = step.filter(|s| over(&s.status)) {
        return match step.conclusion.as_deref() {
            Some("success") => CiEvidence::pass(run, vec![job.clone()]),
            Some("failure") => CiEvidence::fail(run, vec![job.clone()], vec![job.clone()]),
            _ => CiEvidence::unmeasured(run, format!("the step \"{UNIT_STEP}\" concluded {}", ended(&step.conclusion))),
        };
    }
    if !over(&job.status) {
        return CiEvidence::pending(run);
    }
    let concluded = ended(&job.conclusion);
    CiEvidence::unmeasured(
        run,
        if step.is_some() {
            format!("the {UNIT_JOB} job concluded {concluded} before the step \"{UNIT_STEP}\" finished")
        } else {
            format!("the {UNIT_JOB} job concluded {concluded} without running the step \"{UNIT_STEP}\"")
        },
    )
}

/// The static-check steps of the job `gates`.
pub fn read_gates_evidence(sha: &str, runs: &[GithubRun], jobs: &[GithubJob]) -> CiEvidence {
    let run = match readable(sha, runs, None) {
        Ok(run) => run,
        Err(answer) => return answer,
    };
    let Some(gate) = named(jobs, GATES_JOB) else { return absent(run, format!("the CI run finished without the {GATES_JOB} job")) };
    if !over(&gate.status) {
        return CiEvidence::pending(run);
    }
    let steps = GATES_STEPS.map(|name| (name, gate.steps.iter().find(|s| s.name == name)));
    let named_where = |test: &dyn Fn(Option<&GithubStep>) -> bool| -> Vec<&str> { steps.iter().filter(|(_, s)| test(*s)).map(|(name, _)| *name).collect() };
    let missing = named_where(&|s| s.is_none());
    if !missing.is_empty() {
        return CiEvidence::unmeasured(run, format!("the {GATES_JOB} job finished without the steps {}", missing.join(", ")));
    }
    if steps.iter().any(|(_, s)| s.is_some_and(|s| is(&s.conclusion, "failure"))) || is(&gate.conclusion, "failure") {
        return CiEvidence::fail(run, vec![gate.clone()], vec![gate.clone()]);
    }
    let unfinished = named_where(&|s| !s.is_some_and(|s| over(&s.status) && is(&s.conclusion, "success")));
    if !unfinished.is_empty() {
        return CiEvidence::unmeasured(run, format!("{GATES_JOB} finished without a successful verdict from {}", unfinished.join(", ")));
    }
    if !is(&gate.conclusion, "success") {
        return CiEvidence::unmeasured(run, format!("{GATES_JOB} concluded {}", ended(&gate.conclusion)));
    }
    CiEvidence::pass(run, vec![gate.clone()])
}

/// Where the run these rows read is red somewhere else, or `None`.
///
/// The rows read a slice of the run. While it is still going a job of it already
/// red IS the answer; once it has concluded its own conclusion is the truth and
/// the jobs only say where.
pub fn run_red_elsewhere(run: Option<&GithubRun>, jobs: &[GithubJob]) -> Option<String> {
    let run = run?;
    let over = over(&run.status);
    // A cancelled run or job measured nothing: it is not a red.
    if over && (is(&run.conclusion, "success") || is(&run.conclusion, "cancelled")) {
        return None;
    }
    let bad = |c: &Option<String>| c.as_deref().filter(|c| !matches!(*c, "" | "success" | "skipped")).map(str::to_string);
    let named: Vec<String> = jobs
        .iter()
        .filter_map(|j| Some((j, bad(&j.conclusion).filter(|c| c != "cancelled")?)))
        .map(|(j, concluded)| match j.steps.iter().find_map(|s| Some((s, bad(&s.conclusion)?))) {
            Some((step, how)) => format!("job {} at the step \"{}\" ({how})", j.name, step.name),
            None => format!("job {} ({concluded})", j.name),
        })
        .collect();
    if !over && named.is_empty() {
        return None;
    }
    let head = if over { format!("the CI run of this commit concluded {}", ended(&run.conclusion)) } else { "the CI run of this commit is already red while it is still going".into() };
    Some(format!("{head}: {}", if named.is_empty() { "no job of it says where".into() } else { named.join(", ") }))
}

/// The outcome of any job by name, for a repo with a CI of its own. A row that
/// names another workflow reads the jobs of THAT run.
pub fn read_job_evidence(job_name: &str, sha: &str, runs: &[GithubRun], jobs: &[GithubJob], workflow: Option<&str>, jobs_of_run: &JobsOfRun) -> CiEvidence {
    let run = match readable(sha, runs, workflow) {
        Ok(run) => run,
        Err(answer) => return answer,
    };
    let jobs = if workflow.is_some_and(|w| !w.is_empty()) { jobs_of_run.get(&run.id).map(Vec::as_slice).unwrap_or_default() } else { jobs };
    let Some(job) = named(jobs, job_name) else { return absent(run, format!("the CI run finished without the job \"{job_name}\"")) };
    if !over(&job.status) {
        return CiEvidence::pending(run);
    }
    match job.conclusion.as_deref() {
        Some("success") => CiEvidence::pass(run, vec![job.clone()]),
        Some("failure") => CiEvidence::fail(run, vec![job.clone()], vec![job.clone()]),
        _ => CiEvidence::unmeasured(run, format!("the job \"{job_name}\" concluded {}", ended(&job.conclusion))),
    }
}

/// The visual workflow of `sha` as a verdict on the e2e row; `None` is no
/// opinion, never a red.
pub fn read_visual_evidence(sha: &str, runs: &[GithubRun], jobs_of_run: &JobsOfRun) -> Option<CiEvidence> {
    let jobs = |run: &GithubRun| jobs_of_run.get(&run.id).map(Vec::as_slice).unwrap_or_default();
    // A `labeled` event makes a newer run with `screens` skipped: it must not hide the real one.
    let candidates = visual_runs(sha, runs);
    let run = candidates.iter().find(|r| named(jobs(r), "screens").is_some_and(|s| !is(&s.conclusion, "skipped"))).or(candidates.first())?;
    let jobs = jobs(run);
    let Some(screens) = named(jobs, "screens") else { return (!over(&run.status)).then(|| CiEvidence::pending(run)) };
    let regenerate = named(jobs, "regenerate");
    if !over(&screens.status) || regenerate.is_some_and(|r| !over(&r.status)) {
        return Some(CiEvidence::pending(run));
    }
    if let Some(regenerate) = regenerate.filter(|r| is(&r.conclusion, "failure")) {
        return Some(CiEvidence::fail(run, vec![screens.clone(), regenerate.clone()], vec![regenerate.clone()]));
    }
    if is(&screens.conclusion, "failure") {
        // Only a committed baseline cures red screens.
        let commit = named(jobs, "commit-baselines");
        if commit.is_some_and(|c| !over(&c.status)) {
            return Some(CiEvidence::pending(run));
        }
        if !commit.is_some_and(|c| is(&c.conclusion, "success")) {
            return Some(CiEvidence::fail(run, vec![screens.clone()], vec![screens.clone()]));
        }
    }
    None
}

pub(super) fn is_rust_run(run: &GithubRun) -> bool {
    run.path.split('@').next() == Some(format!(".github/workflows/{RUST_WORKFLOW}").as_str())
}

/// The «Rust server» run of `sha` as a verdict on any row; `None` when there is
/// none or it passed.
pub fn read_rust_evidence(sha: &str, runs: &[GithubRun], jobs_of_run: &JobsOfRun) -> Option<CiEvidence> {
    let run = latest_ci_run(sha, runs, Some(RUST_WORKFLOW))?;
    if !over(&run.status) {
        return Some(CiEvidence::pending(run));
    }
    match run.conclusion.as_deref() {
        Some("success") => None,
        Some("failure" | "timed_out") => {
            let jobs = jobs_of_run.get(&run.id).cloned().unwrap_or_default();
            let failed = jobs.iter().filter(|j| is(&j.conclusion, "failure") || is(&j.conclusion, "timed_out")).cloned().collect();
            Some(CiEvidence::fail(run, jobs, failed))
        }
        _ => Some(CiEvidence::unmeasured(run, format!("the Rust server run of this commit concluded {}", ended(&run.conclusion)))),
    }
}

/// Which reader a declared row has.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum RowKind {
    Unit,
    Gates,
    Job(String),
    E2e,
}

pub(super) fn row_kind(contract: &dyn Contract, check: &ReviewCheck) -> RowKind {
    match js::trim(&check.cmd) {
        UNIT_CI_CMD => RowKind::Unit,
        GATES_CI_CMD => RowKind::Gates,
        E2E_CI_CMD => RowKind::E2e,
        _ => contract.job_name(&check.cmd).filter(|j| !j.is_empty()).map_or(RowKind::E2e, RowKind::Job),
    }
}

/// The outcome a declared CI row reads from the runs of its commit.
pub fn read_ci_evidence(contract: &dyn Contract, check: &ReviewCheck, sha: &str, runs: &[GithubRun], jobs: &[GithubJob], jobs_of_run: &JobsOfRun) -> CiEvidence {
    let base = match row_kind(contract, check) {
        RowKind::Unit => read_unit_evidence(sha, runs, jobs),
        RowKind::Gates => read_gates_evidence(sha, runs, jobs),
        RowKind::Job(name) => read_job_evidence(&name, sha, runs, jobs, contract.workflow(&check.cmd).as_deref(), jobs_of_run),
        RowKind::E2e => read_e2e_evidence(sha, runs, jobs),
    };
    if !matches!(base, CiEvidence::Pass { .. } | CiEvidence::Deferred { .. }) {
        return base;
    }
    let visual = (js::trim(&check.cmd) == E2E_CI_CMD).then(|| read_visual_evidence(sha, runs, jobs_of_run)).flatten();
    visual.or_else(|| read_rust_evidence(sha, runs, jobs_of_run)).unwrap_or(base)
}
