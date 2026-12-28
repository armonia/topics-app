//! The rows a CI outcome becomes on the card. The words are read by people and
//! by agents: they are Bun's, byte for byte.

use super::evidence::{is_rust_run, row_kind, CiEvidence, RowKind, GATES_JOB, GATES_STEPS, UNIT_JOB, UNIT_STEP};
use super::github::{GithubJob, GithubRun};
use super::js;
use crate::ports::ci::{CheckRun, Contract, ReviewCheck, NOT_MEASURED_EXIT};

/// Where a row was read, for its links.
#[derive(Clone, Copy, Debug, Default)]
pub struct RowContext<'a> {
    pub repo: Option<&'a str>,
    pub pr_url: Option<&'a str>,
    pub ms: i64,
}

fn filled(text: Option<&str>) -> Option<&str> {
    text.filter(|t| !t.is_empty())
}

fn context_lines(run: Option<&GithubRun>, ctx: &RowContext) -> Vec<String> {
    filled(ctx.pr_url).map(|url| format!("PR: {url}")).into_iter().chain(run.map(|r| format!("run: {}", r.html_url))).collect()
}

fn row(check: &ReviewCheck, ok: bool, code: i64, ms: i64, lines: Vec<String>) -> CheckRun {
    CheckRun { name: check.name.clone(), cmd: check.cmd.clone(), ok, code: Some(code), ms, tail: lines.join("\n"), ..CheckRun::default() }
}

/// A NOT MEASURED row: code 97, the reason first. `transient`: its cause passes
/// by itself, the same commit can be measured again.
pub fn ci_not_measured(check: &ReviewCheck, reason: &str, ctx: &RowContext, run: Option<&GithubRun>, transient: bool) -> CheckRun {
    let mut lines = vec![format!("NOT MEASURED: {reason}")];
    lines.extend(context_lines(run, ctx));
    CheckRun { not_measured: Some(true), transient: transient.then_some(true), ..row(check, false, NOT_MEASURED_EXIT, ctx.ms, lines) }
}

/// No row is red, and one without a verdict says its cause passes by itself.
pub fn ci_remeasurable(rows: &[CheckRun]) -> bool {
    !rows.iter().any(|r| !r.ok && r.not_measured != Some(true) && !r.timed_out) && rows.iter().any(|r| r.not_measured == Some(true) && r.transient == Some(true))
}

/// A row that names the head of an earlier delivery is no verdict of this commit:
/// it becomes a transient NOT MEASURED, and the round is measured again.
pub fn ci_row_of_this_head(row: CheckRun, check: &ReviewCheck, commit: Option<&str>) -> CheckRun {
    let (Some(read), Some(commit)) = (filled(row.ci_commit.as_deref()), filled(commit)) else { return row };
    let n = read.len().min(commit.len());
    if n >= 7 && read.as_bytes()[..n] == commit.as_bytes()[..n] {
        return row;
    }
    let reason = format!("the CI evidence describes commit {}, not {}", js::cut(read, 8), js::cut(commit, 8));
    ci_not_measured(check, &reason, &RowContext::default(), None, true)
}

/// Nothing of this card's own to measure: it lets the delivery through and never
/// reads as a verdict GitHub did not give.
pub fn ci_skipped(check: &ReviewCheck, reason: &str) -> CheckRun {
    CheckRun { skipped: Some(true), ..row(check, true, 0, 0, vec![format!("SKIPPED: {reason}")]) }
}

/// A row the pull request CI left to the merge group.
pub fn ci_deferred_to_queue(check: &ReviewCheck, reason: &str, ctx: &RowContext, run: &GithubRun) -> CheckRun {
    let skipped = ci_skipped(check, reason);
    let mut lines = vec![skipped.tail.clone()];
    lines.extend(context_lines(Some(run), ctx));
    CheckRun { ms: ctx.ms, deferred_to_queue: Some(true), ci_commit: Some(run.head_sha.clone()), tail: lines.join("\n"), ..skipped }
}

/// The green row of a round its own run contradicts: what it measured stays in
/// the tail, and the row stops being a green.
pub fn contradicted_by_its_run(row: CheckRun, why: &str) -> CheckRun {
    CheckRun { ok: false, code: Some(1), ci_run_red: Some(why.into()), tail: format!("{}\n{why}", row.tail), ..row }
}

fn names(jobs: &[GithubJob]) -> String {
    jobs.iter().map(|j| j.name.as_str()).collect::<Vec<_>>().join(", ")
}

fn job_list(kind: &RowKind, jobs: &[GithubJob], pass: bool) -> String {
    let conclusion = |c: &Option<String>| c.clone().unwrap_or_else(|| "null".into());
    match kind {
        RowKind::Unit => format!("step \"{UNIT_STEP}\" of job {UNIT_JOB}: {}", if pass { "success" } else { "failure" }),
        RowKind::Gates => {
            let gate = jobs.first();
            let steps = gate.map(|g| g.steps.as_slice()).unwrap_or_default();
            let declared = GATES_STEPS.iter().map(|name| {
                let how = steps.iter().find(|s| s.name == *name).and_then(|s| s.conclusion.as_deref());
                format!("{name} {}", how.unwrap_or("without a conclusion"))
            });
            // A red step outside the declared ones, a spec-flow check for example.
            let extra = steps.iter().filter(|s| s.conclusion.as_deref() == Some("failure") && !GATES_STEPS.contains(&s.name.as_str())).map(|s| format!("{} failure", s.name));
            let how = gate.and_then(|g| g.conclusion.as_deref()).unwrap_or(if pass { "pass" } else { "fail" });
            format!("job {GATES_JOB}: {how}; steps: {}", declared.chain(extra).collect::<Vec<_>>().join(", "))
        }
        RowKind::Job(_) | RowKind::E2e => format!("jobs: {}", jobs.iter().map(|j| format!("{} {}", j.name, conclusion(&j.conclusion))).collect::<Vec<_>>().join(", ")),
    }
}

/// The row of a settled outcome; `None` while it is pending. `fail_rows`: the
/// `(fail)` rows of its log.
pub fn ci_check_run(contract: &dyn Contract, check: &ReviewCheck, outcome: &CiEvidence, ctx: &RowContext, fail_rows: &[String]) -> Option<CheckRun> {
    // A verdict of the Rust server run has its own jobs, not the steps the row reads in ci.yml.
    let rust = outcome.run().is_some_and(is_rust_run);
    let kind = if rust { RowKind::Job("Rust server".into()) } else { row_kind(contract, check) };
    let label = match &kind {
        RowKind::Unit => "unit tests".to_string(),
        RowKind::Gates => "typecheck, lint and static guard rails".to_string(),
        RowKind::Job(name) if rust => name.clone(),
        RowKind::Job(name) => format!("job {name}"),
        RowKind::E2e => "e2e".to_string(),
    };
    Some(match outcome {
        CiEvidence::Pending { .. } => return None,
        CiEvidence::NotMeasured { run, reason } => ci_not_measured(check, reason, ctx, run.as_ref(), false),
        CiEvidence::Deferred { run, reason } => ci_deferred_to_queue(check, reason, ctx, run),
        CiEvidence::Pass { run, jobs } => {
            let mut lines = vec![format!("{label} green on the pull request CI")];
            lines.extend(context_lines(Some(run), ctx));
            lines.push(job_list(&kind, jobs, true));
            CheckRun { ci_commit: Some(run.head_sha.clone()), ..row(check, true, 0, ctx.ms, lines) }
        }
        CiEvidence::Fail { run, jobs, failed, red_elsewhere } => {
            let elsewhere = red_elsewhere.clone().filter(|e| !e.is_empty());
            let mut lines = vec![format!("{label} red on the pull request CI: {}", names(failed))];
            lines.extend(elsewhere.as_ref().map(|e| format!("look there first, the shards stop when unit or gates is red: {e}")));
            lines.extend(context_lines(Some(run), ctx));
            lines.push(job_list(&kind, jobs, false));
            if kind == RowKind::Gates {
                lines.push("Log: apri il job gates nei controlli della pull request.".into());
            } else {
                let repo = filled(ctx.repo).map(|r| format!(" -R {r}")).unwrap_or_default();
                lines.extend(failed.iter().map(|j| format!("log of {}: gh run view --job {} --log-failed{repo}", j.name, j.id)));
            }
            lines.extend_from_slice(fail_rows);
            CheckRun { ci_run_red: elsewhere, ci_commit: Some(run.head_sha.clone()), ..row(check, false, 1, ctx.ms, lines) }
        }
    })
}
