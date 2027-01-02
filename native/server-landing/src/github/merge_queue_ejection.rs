//! A pull request the merge queue threw out: whose red was it.
//!
//! The jobs of the merge group decide. A job that failed at a step of its own is
//! the card's red: no realign, no push, no re-arm. A red only the infrastructure
//! carries is the environment's. A red that names only tests the pull request
//! never touched, its own CI green, goes back in the queue ONCE per head, and so
//! does a fall the jobs prove to be the infrastructure's.

use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

use super::gh::{exited, said, spawn};
use super::merge_queue_graphql::{group_commit, parse, Jobs};
use super::queue_red_hold::{QueueRedVerdict, MAX_HOLD_HOURS};
use super::text::{head as cut, last_lines, nullable, pattern, trim, trim_end};
use crate::ports::{GithubJob, Got, Runner};

/// The runner's own steps: what fails there fails for every pull request.
static SETUP_STEP: LazyLock<Regex> = LazyLock::new(|| {
    pattern(concat!(
        r"(?i)^(set up job|complete job|post [^\r\n]+|initialize containers|stop containers",
        r"|run actions/(checkout|setup-[0-9a-z_-]+|cache)(?-u:\b)[^\r\n]*|checkout( repo(sitory)?)?",
        r"|set ?up (node|bun|python|go|java|rust|pnpm|node\.?js)(?-u:\b)[^\r\n]*",
        r"|setup[- ](node|bun|python|go|java|rust|pnpm)(?-u:\b)[^\r\n]*)$",
    ))
});

pub fn is_setup_step(name: &str) -> bool {
    SETUP_STEP.is_match(trim(name))
}

/// The first step of a job that did not finish green: failed, cancelled, or still hanging.
fn stuck_step(job: &GithubJob) -> Option<(&str, &str)> {
    job.steps.iter().flatten().find_map(|s| {
        if s.status != "completed" {
            return Some((s.name.as_str(), s.status.as_str()));
        }
        s.conclusion.as_deref().filter(|c| !matches!(*c, "success" | "skipped")).map(|c| (s.name.as_str(), c))
    })
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum EjectionVerdict {
    /// A job failed at a step of the code being merged: the agent has something to fix.
    Own { job: GithubJob, step: String },
    /// Red on tests the pull request never touched, first time: back in the queue once.
    Retry { job: GithubJob, step: String, tests: Vec<String> },
    /// Nothing points at the card. `proven`: a job shows the breakage.
    Environmental { why: String, proven: bool },
}

/// What it takes to suspect a flaky test; without it every red of the code is the card's.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlakeFacts {
    /// Test files the failed logs name.
    pub failed_tests: Vec<String>,
    /// Files the pull request changes.
    pub touched: Vec<String>,
    pub green_on_pr: bool,
    /// This head already left the queue for failed checks before.
    pub earlier_red: bool,
}

static FAILED_TEST: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"[✗✘][\s\x{FEFF}][^\n\r\x{2028}\x{2029}]*?((?:[0-9A-Za-z_.@-]+/)+[0-9A-Za-z_.@-]+\.(?:test|spec)\.[cm]?[tj]sx?)"));

/// The test files a log marks as failed, each once.
pub fn failed_test_files(log: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for found in FAILED_TEST.captures_iter(log).filter_map(|c| c.get(1)) {
        if !out.iter().any(|f| f == found.as_str()) {
            out.push(found.as_str().into());
        }
    }
    out
}

static CHECK_STEP: LazyLock<Regex> = LazyLock::new(|| pattern(r"^(Unit \+ integration tests|Gates \([^\n\r\x{2028}\x{2029}]*\))$"));

/// The jobs of ci.yml that sum up others.
fn is_summary(job: &str) -> bool {
    matches!(job, "unit" | "check" | "verdict")
}

/// The `unit` that runs the suite itself has its own preparation; the one that only added
/// the shards up, still on branches made before, has none.
const SUITE_PREPARED_STEP: &str = "Preparation done";

/// Does this job only report the others: a summary name, and not the `unit` that runs the suite.
pub(super) fn sums_up(job: &GithubJob) -> bool {
    is_summary(&job.name) && !(job.name == "unit" && job.steps.iter().flatten().any(|s| s.name == SUITE_PREPARED_STEP))
}

/// Is `step` the one where a summary job reports the others' result.
fn is_summary_red(job: &str, step: &str) -> bool {
    match job {
        "unit" => step == "Every shard green",
        "check" => CHECK_STEP.is_match(step),
        "verdict" => step.starts_with("Red when a blocking job failed"),
        _ => false,
    }
}

fn is_green(job: &GithubJob) -> bool {
    matches!(job.conclusion.as_deref(), Some("success" | "skipped"))
}

/// The rule, pure: the merge group's jobs in, whose red it is out.
pub fn classify_ejection(jobs: &[GithubJob], flake: Option<&FlakeFacts>) -> EjectionVerdict {
    let mut env = Vec::new();
    // A summary is judged on its own only when nothing else in the run explains it.
    let explained = jobs.iter().any(|j| !is_green(j) && !sums_up(j));
    for job in jobs.iter().filter(|j| !is_green(j)) {
        let step = stuck_step(job);
        let failed = job.conclusion.as_deref() == Some("failure");
        if explained && sums_up(job) && (!failed || step.is_none_or(|(name, _)| is_summary_red(&job.name, name))) {
            continue;
        }
        match step {
            Some((name, how)) if is_setup_step(name) => env.push(format!("job {} at the step \"{name}\" ({how})", job.name)),
            // A step left unfinished under a failed job is a lost runner: a step the code broke concludes.
            Some((name, "failure" | "timed_out")) if failed => {
                let suspect = flake.filter(|f| {
                    !f.earlier_red && f.green_on_pr && !f.failed_tests.is_empty() && f.failed_tests.iter().all(|t| !f.touched.contains(t))
                });
                let (job, step) = (job.clone(), name.to_string());
                return match suspect {
                    Some(f) => EjectionVerdict::Retry { job, step, tests: f.failed_tests.clone() },
                    None => EjectionVerdict::Own { job, step },
                };
            }
            // Cancelled or timed out, or failed with no step of its own: the runner ended it, not the code.
            _ => match job.conclusion.as_deref() {
                Some(how @ ("cancelled" | "timed_out")) => env.push(format!("job {} ({how})", job.name)),
                Some("failure") => env.push(format!("job {} (runner lost)", job.name)),
                _ => {}
            },
        }
    }
    if env.is_empty() {
        EjectionVerdict::Environmental { why: "no job of the merge group names a step of the code".into(), proven: false }
    } else {
        EjectionVerdict::Environmental { why: env.join(", "), proven: true }
    }
}

/// The merge group run of an ejection. Without a run there are no jobs either.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EjectionEvidence {
    #[serde(default)]
    pub run_id: Option<u64>,
    pub run_url: Option<String>,
    pub jobs: Vec<GithubJob>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PullFacts {
    pub touched: Vec<String>,
    /// The pull request's own CI on that head.
    pub green: bool,
}

/// What is read about an ejection on demand.
pub trait EjectionReads: Sync {
    /// The end of a job's failed log.
    fn log(&self, job_id: u64) -> Option<String>;
    fn pull_request(&self, head: &str) -> Got<PullFacts>;
}

const LOG_LINES: usize = 60;
/// Pages of 100 merge_group runs read before giving up on the group.
const RUN_PAGES: usize = 5;

/// The real reads, through `gh`.
pub struct GhEjection<'a> {
    pub runner: &'a dyn Runner,
    pub cwd: &'a str,
    pub repo: &'a str,
    pub pr: u64,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Run {
    id: u64,
    #[serde(deserialize_with = "nullable")]
    html_url: String,
    #[serde(deserialize_with = "nullable")]
    head_branch: String,
    #[serde(deserialize_with = "nullable")]
    created_at: String,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Runs {
    #[serde(deserialize_with = "nullable")]
    workflow_runs: Vec<Run>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Check {
    status: Option<String>,
    conclusion: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Checks {
    total_count: Option<usize>,
    #[serde(deserialize_with = "nullable")]
    check_runs: Vec<Check>,
}

/// `Date.parse` of the times GitHub writes; `None` for `NaN`.
fn millis(at: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(at).ok().map(|t| t.timestamp_millis())
}

impl GhEjection<'_> {
    fn json<T: serde::de::DeserializeOwned>(&self, path: &str) -> Got<T> {
        let argv = ["gh", "api", path];
        let out = spawn(self.runner, &argv, self.cwd);
        if out.code != 0 {
            return Err(exited(&argv, &out, 300));
        }
        parse(&out.stdout).map_err(|why| format!("unreadable answer: SyntaxError: {why}"))
    }

    /// The newest merge group run of the pull request started before the ejection. A list that
    /// cannot be read is an error (retry later), never "nothing red".
    pub fn evidence(&self, ejected_at: Option<&str>) -> Got<EjectionEvidence> {
        let ejected_at = ejected_at.filter(|at| !at.is_empty());
        let before = ejected_at.map_or(Some(i64::MAX), millis);
        let mut mine: Option<(i64, Run)> = None;
        // A busy queue pushes the group out of the newest 100 runs: page until it shows up.
        for page in 1..=RUN_PAGES {
            let runs: Runs = self.json(&format!("repos/{}/actions/runs?event=merge_group&per_page=100&page={page}", self.repo))?;
            let full = runs.workflow_runs.len() >= 100;
            for run in runs.workflow_runs {
                let ours = run.head_branch.strip_prefix("gh-readonly-queue/").is_some_and(|rest| !rest.starts_with("/pr-") && group_commit(rest, self.pr).is_some());
                let (Some(at), Some(before)) = (millis(&run.created_at), before) else { continue };
                if ours && at <= before && mine.as_ref().is_none_or(|(best, _)| at > *best) {
                    mine = Some((at, run));
                }
            }
            if mine.is_some() || !full {
                break;
            }
        }
        let Some((_, run)) = mine else { return Ok(EjectionEvidence::default()) };
        let jobs: Jobs = self.json(&format!("repos/{}/actions/runs/{}/jobs?per_page=100", self.repo, run.id))?;
        Ok(EjectionEvidence { run_id: Some(run.id), run_url: Some(run.html_url), jobs: jobs.jobs })
    }
}

/// `--jq` prints one name per line across all pages; a renamed file counts under both names.
pub(super) fn pull_request_files(runner: &dyn Runner, cwd: &str, repo: &str, pr: u64) -> Got<Vec<String>> {
    let path = format!("repos/{repo}/pulls/{pr}/files?per_page=100");
    let out = spawn(runner, &["gh", "api", &path, "--paginate", "--jq", ".[] | .filename, (.previous_filename // empty)"], cwd);
    if out.code != 0 {
        return Err(format!("the files of PR #{pr} cannot be read: {}", said(&out, 200)));
    }
    Ok(out.stdout.split('\n').filter(|f| !f.is_empty()).map(str::to_string).collect())
}

pub(super) fn failed_log(runner: &dyn Runner, cwd: &str, repo: &str, job_id: u64) -> Option<String> {
    let out = spawn(runner, &["gh", "run", "view", "--job", &job_id.to_string(), "--log-failed", "-R", repo], cwd);
    (out.code == 0).then_some(out.stdout)
}

impl EjectionReads for GhEjection<'_> {
    fn log(&self, job_id: u64) -> Option<String> {
        let log = failed_log(self.runner, self.cwd, self.repo, job_id)?;
        Some(last_lines(&trim_end(&log).split('\n').collect::<Vec<_>>(), LOG_LINES))
    }

    fn pull_request(&self, head: &str) -> Got<PullFacts> {
        let touched = pull_request_files(self.runner, self.cwd, self.repo, self.pr)?;
        let checks: Checks = self.json(&format!("repos/{}/commits/{head}/check-runs?per_page=100", self.repo))?;
        let all = &checks.check_runs;
        // A list cut at 100 is not proof of green.
        let green = all.len() >= checks.total_count.unwrap_or(0)
            && all.iter().any(|c| c.conclusion.as_deref() == Some("success"))
            && all.iter().all(|c| c.status.as_deref() == Some("completed") && !matches!(c.conclusion.as_deref(), Some("failure" | "timed_out")));
        Ok(PullFacts { touched, green })
    }
}

/// Why a pull request did not go back in the queue. `later`: GitHub has no answer yet.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EnqueueRefusal {
    pub error: String,
    pub later: bool,
}

/// How to put a pull request back in the queue, and whether this head already had its turn.
pub struct EjectionRetry<'a> {
    pub earlier_red: bool,
    pub enqueue: &'a dyn Fn(u64, &str) -> Result<(), EnqueueRefusal>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "code", rename_all = "kebab-case")]
pub enum EjectionDecision {
    /// The card's own red: back to its agent.
    MergeQueueEjectedRed { reason: String },
    PullRequestWaitingCi {
        reason: String,
        /// A sentence for the card's thread when the board put it back in the queue.
        #[serde(skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
}

fn waiting(reason: String) -> EjectionDecision {
    EjectionDecision::PullRequestWaitingCi { reason, note: None }
}

/// Runs `work` on every item at once and keeps the order: these are downloads.
pub(super) fn together<T: Sync, R: Send>(items: &[T], work: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let work = &work;
    std::thread::scope(|scope| {
        let running: Vec<_> = items.iter().map(|item| scope.spawn(move || work(item))).collect();
        running.into_iter().filter_map(|t| t.join().ok()).collect()
    })
}

/// The facts for a flake; `None` = judge as before.
fn flake_facts(evidence: &EjectionEvidence, reads: &dyn EjectionReads, head: &str) -> Option<FlakeFacts> {
    let failed: Vec<u64> = evidence.jobs.iter().filter(|j| j.conclusion.as_deref() == Some("failure")).map(|j| j.id).collect();
    let logs = together(&failed, |id| reads.log(*id).unwrap_or_default());
    let failed_tests = failed_test_files(&logs.join("\n"));
    if failed_tests.is_empty() {
        return None;
    }
    let pull = reads.pull_request(head).ok()?;
    Some(FlakeFacts { failed_tests, touched: pull.touched, green_on_pr: pull.green, earlier_red: false })
}

/// What the board does with an ejected pull request whose head is still the branch's tip.
/// `queue_red` says, for the merge group's run, whether its red is one the queue already knows.
pub fn decide_ejection(
    evidence: &Got<EjectionEvidence>,
    reads: &dyn EjectionReads,
    pr: u64,
    head: &str,
    repo: &str,
    retry: Option<&EjectionRetry<'_>>,
    queue_red: Option<&dyn Fn(u64) -> QueueRedVerdict>,
) -> EjectionDecision {
    let evidence = match evidence {
        Ok(evidence) => evidence,
        // allow-italian: reason shown on the card
        Err(error) => return waiting(format!("PR #{pr} uscita dalla merge queue, ma i job del gruppo di merge non si leggono ({}): niente riallineamento, push né riarmo, si riprova al giro successivo", cut(error, 160))),
    };
    // A red the queue saw on other pull requests too (`queue_red_hold.rs`) comes before the card's turns.
    let known = queue_red.zip(evidence.run_id).map_or(QueueRedVerdict::None, |(gate, run)| gate(run));
    let decision = decide_with(&known, evidence, reads, pr, head, repo, retry);
    let QueueRedVerdict::Expired { tests } = &known else { return decision };
    // The wait is over and the card is judged like any other: whoever reads it is told why.
    let late = format!("La PR #{pr} ha aspettato oltre {MAX_HOLD_HOURS} ore la cura di {}, che non è su main: l'attesa è scaduta. ", tests.join(", ")); // allow-italian: reason shown on the card
    match decision {
        EjectionDecision::MergeQueueEjectedRed { reason } => EjectionDecision::MergeQueueEjectedRed { reason: late + &reason },
        EjectionDecision::PullRequestWaitingCi { reason, note } => {
            EjectionDecision::PullRequestWaitingCi { reason: format!("{late}{reason}"), note: note.map(|n| format!("{late}{n}")) }
        }
    }
}

fn decide_with(
    known: &QueueRedVerdict,
    evidence: &EjectionEvidence,
    reads: &dyn EjectionReads,
    pr: u64,
    head: &str,
    repo: &str,
    retry: Option<&EjectionRetry<'_>>,
) -> EjectionDecision {
    match known {
        QueueRedVerdict::Hold { tests } => {
            // allow-italian: reason shown on the card
            return waiting(format!("PR #{pr} ferma: il gruppo di merge è caduto su un rosso già visto su altre PR ({}), che ha la sua card di cura. La card resta approvata e la PR rientra quando la cura è su main", tests.join(", ")));
        }
        QueueRedVerdict::Cured { tests } => {
            // The repair explains the fall: back in the queue even when this head already had its turn.
            if let Some(retry) = retry {
                let tests = tests.join(", ");
                match (retry.enqueue)(pr, head) {
                    Ok(()) => {
                        return EjectionDecision::PullRequestWaitingCi {
                            reason: format!("PR #{pr} rimessa nella merge queue: la cura di {tests} è su main, decide il nuovo gruppo di merge"), // allow-italian: reason shown on the card
                            note: Some(format!("La PR #{pr} era ferma per il rosso di {tests}: la cura è su main, rimessa in coda.")), // allow-italian: note on the card
                        };
                    }
                    // allow-italian: reason shown on the card
                    Err(refused) if refused.later => return waiting(format!("PR #{pr} da rimettere nella merge queue ({}): si riprova al giro successivo", cut(&refused.error, 160))),
                    Err(_) => {}
                }
            }
        }
        QueueRedVerdict::None | QueueRedVerdict::Unread | QueueRedVerdict::Expired { .. } => {}
    }
    let retry = retry.filter(|r| !r.earlier_red);
    let facts = retry.and_then(|_| flake_facts(evidence, reads, head));
    let run_url = evidence.run_url.as_deref().map(|u| format!("\nrun: {u}")).unwrap_or_default();
    // Once per head: `None` when GitHub refused for good.
    let put_back = |why: String, note: String| -> Option<EjectionDecision> {
        match (retry?.enqueue)(pr, head) {
            Ok(()) => Some(EjectionDecision::PullRequestWaitingCi { reason: why, note: Some(note) }),
            // allow-italian: reason shown on the card
            Err(refused) if refused.later => Some(waiting(format!("PR #{pr} da rimettere nella merge queue ({}): si riprova al giro successivo", cut(&refused.error, 160)))),
            Err(_) => None,
        }
    };
    let (job, step) = match classify_ejection(&evidence.jobs, facts.as_ref()) {
        EjectionVerdict::Retry { job, step, tests } => {
            let tests = tests.join(", ");
            let again = put_back(
                format!("PR #{pr} rimessa nella merge queue: il rosso è su test che la PR non tocca ({tests}), decide il nuovo gruppo di merge"), // allow-italian: reason shown on the card
                format!("La PR #{pr} era uscita dalla merge queue per un rosso su test che non tocca ({tests}), con la CI della PR verde: rimessa in coda una sola volta. Al secondo rosso la card torna indietro.{run_url}"), // allow-italian: note on the card
            );
            match again {
                Some(decision) => return decision,
                None => (job, step),
            }
        }
        EjectionVerdict::Environmental { why, proven } => {
            let again = if proven {
                put_back(
                    format!("PR #{pr} rimessa nella merge queue: il gruppo era caduto per l'infrastruttura ({why}), decide il nuovo gruppo di merge"), // allow-italian: reason shown on the card
                    format!("La PR #{pr} era uscita dalla merge queue per un guasto dell'infrastruttura ({why}): rimessa in coda una sola volta.{run_url}"), // allow-italian: note on the card
                )
            } else {
                None
            };
            // allow-italian: reason shown on the card
            return again.unwrap_or_else(|| waiting(format!("PR #{pr} tolta dalla merge queue per un rosso ambientale ({why}): niente riallineamento, push né riarmo da parte della board{run_url}")));
        }
        EjectionVerdict::Own { job, step } => (job, step),
    };
    if *known == QueueRedVerdict::Unread {
        // allow-italian: reason shown on the card
        return waiting(format!("PR #{pr} uscita dalla merge queue: la CI non ha ancora letto il gruppo per dire se il rosso è anche di altre PR, si riprova al giro successivo"));
    }
    let link = job.html_url.as_deref().filter(|u| !u.is_empty()).map(|u| format!("\njob: {u}")).unwrap_or_default();
    let log = reads.log(job.id).filter(|l| !l.is_empty());
    let log = log.map(|l| format!("\n--- ultime righe del log di {} ---\n{l}", job.name)).unwrap_or_default(); // allow-italian: reason shown on the card
    EjectionDecision::MergeQueueEjectedRed {
        reason: format!(
            "GitHub ha tolto la PR #{pr} dalla merge queue per failed_checks: il job {} è rosso allo step \"{step}\" sul commit {} messo sopra main. La board non la rimette in coda: correggi il ramo, poi rimetti in review.{run_url}{link}\nlog: gh run view --job {} --log-failed -R {repo}{log}", // allow-italian: reason shown on the card
            job.name,
            cut(head, 10),
            job.id,
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::RefCell;

    fn job(name: &str, conclusion: &str, step: Option<&str>) -> GithubJob {
        let steps = step.map(|s| json!([{ "name": s, "status": "completed", "conclusion": "failure" }]));
        serde_json::from_value(json!({ "id": 5, "name": name, "status": "completed", "conclusion": conclusion, "steps": steps })).unwrap()
    }

    struct Reads {
        log: &'static str,
        touched: &'static str,
        green: bool,
    }

    impl EjectionReads for Reads {
        fn log(&self, _: u64) -> Option<String> {
            Some(self.log.into())
        }
        fn pull_request(&self, _: &str) -> Got<PullFacts> {
            Ok(PullFacts { touched: vec![self.touched.into()], green: self.green })
        }
    }

    fn decide(jobs: Vec<GithubJob>, reads: Reads, earlier_red: bool) -> (EjectionDecision, usize) {
        let asked = RefCell::new(0);
        let enqueue = |_: u64, _: &str| {
            *asked.borrow_mut() += 1;
            Ok(())
        };
        let evidence = Ok(EjectionEvidence { run_id: Some(1), run_url: Some("u".into()), jobs });
        let decision = decide_ejection(&evidence, &reads, 7, "abcdef0123456789", "o/r", Some(&EjectionRetry { earlier_red, enqueue: &enqueue }), None);
        let count = *asked.borrow();
        (decision, count)
    }

    const FLAKY: &str = " ✗ tests/a.test.ts › slow";

    #[test]
    fn a_red_of_the_card_is_never_put_back_in_the_queue() {
        let red = || vec![job("e2e", "failure", Some("Run tests"))];
        for reads in [
            Reads { log: "typecheck failed", touched: "x.ts", green: true },
            Reads { log: FLAKY, touched: "tests/a.test.ts", green: true },
            Reads { log: FLAKY, touched: "x.ts", green: false },
        ] {
            let (decision, asked) = decide(red(), reads, false);
            assert!(matches!(decision, EjectionDecision::MergeQueueEjectedRed { .. }));
            assert_eq!(asked, 0);
        }
    }

    #[test]
    fn only_the_unit_job_that_ran_the_suite_speaks_for_itself() {
        let suite: GithubJob = serde_json::from_value(json!({ "id": 5, "name": "unit", "status": "completed", "conclusion": "failure", "steps": [
            { "name": "Preparation done", "status": "completed", "conclusion": "success" },
            { "name": "Unit + integration tests", "status": "completed", "conclusion": "failure" }] }))
        .unwrap();
        assert!(!sums_up(&suite));
        assert!(sums_up(&job("unit", "failure", Some("Every shard green"))));
        assert!(sums_up(&job("check", "failure", Some("Unit + integration tests"))));
    }

    /// @covers LAND-31
    #[test]
    fn a_suspected_flake_and_an_infrastructure_fall_get_one_turn_per_head() {
        let reads = || Reads { log: FLAKY, touched: "x.ts", green: true };
        assert_eq!(decide(vec![job("e2e", "failure", Some("Run tests"))], reads(), false).1, 1);
        let (second, asked) = decide(vec![job("e2e", "failure", Some("Run tests"))], reads(), true);
        assert!(matches!(second, EjectionDecision::MergeQueueEjectedRed { .. }));
        assert_eq!(asked, 0);
        assert_eq!(decide(vec![job("e2e", "cancelled", None)], reads(), false).1, 1);
        assert_eq!(decide(vec![job("e2e", "cancelled", None)], reads(), true).1, 0);
    }

    #[test]
    fn a_red_the_queue_knows_is_not_the_cards() {
        let evidence = Ok(EjectionEvidence { run_id: Some(9), run_url: None, jobs: vec![job("e2e", "failure", Some("Run tests"))] });
        let reads = Reads { log: "typecheck failed", touched: "x.ts", green: true };
        let ask = |known: QueueRedVerdict| {
            let asked = RefCell::new(0);
            let enqueue = |_: u64, _: &str| {
                *asked.borrow_mut() += 1;
                Ok(())
            };
            let gate = |_: u64| known.clone();
            // The head already had its turn: only a repair gives it another.
            let retry = EjectionRetry { earlier_red: true, enqueue: &enqueue };
            let decision = decide_ejection(&evidence, &reads, 7, "abc", "o/r", Some(&retry), Some(&gate));
            let count = *asked.borrow();
            (decision, count)
        };
        let tests = || vec!["t/a.test.ts".to_string()];
        let (held, asked) = ask(QueueRedVerdict::Hold { tests: tests() });
        assert!(matches!(held, EjectionDecision::PullRequestWaitingCi { note: None, .. }));
        assert_eq!(asked, 0);
        let (cured, asked) = ask(QueueRedVerdict::Cured { tests: tests() });
        assert!(matches!(cured, EjectionDecision::PullRequestWaitingCi { note: Some(_), .. }));
        assert_eq!(asked, 1);
        assert!(matches!(ask(QueueRedVerdict::Unread).0, EjectionDecision::PullRequestWaitingCi { note: None, .. }));
        assert!(matches!(ask(QueueRedVerdict::None).0, EjectionDecision::MergeQueueEjectedRed { .. }));
    }

    #[test]
    fn unreadable_jobs_are_never_read_as_nothing_red() {
        let reads = Reads { log: "", touched: "", green: true };
        let decision = decide_ejection(&Err("502".into()), &reads, 7, "abc", "o/r", None, None);
        assert!(matches!(decision, EjectionDecision::PullRequestWaitingCi { note: None, .. }));
    }
}
