//! The pre-review checks of a delivery over `server-review`: `FlowGate` is its
//! [`ChecksGate`], `FlowChecks` its runner (`review-checks*.ts`) and its CI
//! evidence (`ci-evidence.ts`).
//!
//! A row nobody can read is "not measured", never green. A quiet copy pushes no
//! branch and opens no pull request.
//!
//! Each command waits on the memory floor of `review::brakes`.
//!
//! Not wired: the paid reader of a free model's delivery (`free-gate.ts`),
//! which is then refused.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::Duration;

use topics_server_core::rusqlite::OptionalExtension;
use topics_server_landing::ports::flow::*;
use topics_server_landing::ports::QueueMode;
use topics_server_review::api::checks as checks_api;
use topics_server_review::api::ci as ci_api;
use topics_server_review::ports::checks as cp;
use topics_server_review::ports::ci;
use topics_server_shared::server::quiet_mode::is_quiet_mode;
use topics_server_shared::shared::free_models::is_free_task_model;

use super::super::review::{card_pictures, checks_memory_floor, ChecksGate, ReviewHost};
use super::flow::Host;

/// A shape of one module as the shape of another: same field names in JSON.
macro_rules! reshape {
    ($value:expr) => {
        serde_json::to_value($value).and_then(serde_json::from_value).map_err(|e| e.to_string())
    };
}

fn quiet() -> bool {
    is_quiet_mode(&topics_server_shared::api::process_env())
}

fn interrupt_of(reason: checks_api::InterruptReason) -> Interrupt {
    match reason {
        checks_api::InterruptReason::Shutdown => Interrupt::Shutdown,
        checks_api::InterruptReason::Swap => Interrupt::Swap,
        checks_api::InterruptReason::Cancelled => Interrupt::Cancelled,
    }
}

fn reason_of(interrupt: Interrupt) -> checks_api::InterruptReason {
    match interrupt {
        Interrupt::Shutdown => checks_api::InterruptReason::Shutdown,
        Interrupt::Swap => checks_api::InterruptReason::Swap,
        Interrupt::Cancelled => checks_api::InterruptReason::Cancelled,
    }
}

/// The lane of a gate round, as the flow sees it.
struct Held(checks_api::ChecksLane);

impl Lane for Held {
    fn release(&self) {
        self.0.release();
    }
    fn interrupted(&self) -> Option<Interrupt> {
        self.0.signal.is_cancelled().then_some(Interrupt::Cancelled)
    }
}

impl Host {
    /// `attachCardEvidence`, over once it returns: for who must not go on before the pictures
    /// are on the card.
    pub(super) fn attach_card_evidence_now(&self, task_id: &str, sha: &str, cwd: &str) {
        let Some(review) = self.words() else { return };
        let pictures = card_pictures(&review);
        if let Err(error) = self.wait(async move { pictures.attach(task_id, Some((sha, cwd)), None).await }) {
            eprintln!("[ci-card-evidence] {error}");
        }
    }

    fn gate(&self) -> Option<Arc<ChecksGate>> {
        self.find::<ChecksGate>()
    }

    fn brakes(&self) -> Option<Arc<checks_api::Brakes>> {
        self.find::<checks_api::Brakes>()
    }

    /// The memory floor of this server's checks.
    pub(super) fn floor(&self) -> Option<checks_api::MemoryFloor> {
        self.app().ok().map(|app| checks_memory_floor(&app))
    }

    fn words(&self) -> Option<Arc<ReviewHost>> {
        self.find::<ReviewHost>()
    }

    /// The rows in the shape of the runner; one that cannot be read is dropped,
    /// so the round reads as short of rows, never as whole.
    fn rows(runs: &[CheckRun]) -> Vec<cp::CheckRun> {
        runs.iter().filter_map(|r| reshape!(r).map_err(|e| eprintln!("[checks] row {} unreadable: {e}", r.name)).ok()).collect()
    }
}

impl FlowGate for Host {
    fn forget(&self, task_id: &str) {
        if let Some(gate) = self.gate() {
            gate.forget(task_id);
        }
    }
    fn is_running(&self, task_id: &str) -> bool {
        self.gate().is_some_and(|gate| gate.is_running(task_id))
    }
    fn has_verdict_for(&self, task_id: &str, commit: Option<&str>) -> bool {
        self.gate().is_some_and(|gate| gate.verdict_for(task_id, commit))
    }
    fn leg(&self, task_id: &str, commit: Option<&str>, leg_ms: u64, run: GateRun) -> ChecksLeg {
        let Some(gate) = self.gate() else { return ChecksLeg::Interrupted(None) };
        let runtime = self.runtime.clone();
        let job = move |lane: checks_api::ChecksLane| async move {
            let done = tokio::task::spawn_blocking(move || {
                let _inside = runtime.enter();
                run(&Held(lane))
            });
            match done.await {
                Ok(Ok(verdict)) => Ok(Some(checks_api::ChecksVerdict { ok: verdict.ok, comment: verdict.comment })),
                Ok(Err(interrupt)) => Err(checks_api::RunFailure::Interrupted(checks_api::ChecksInterrupted(reason_of(interrupt)))),
                Err(error) => Err(checks_api::RunFailure::Failed(error.to_string())),
            }
        };
        let (task, commit) = (task_id.to_string(), commit.map(str::to_string));
        let leg_ms = i64::try_from(leg_ms).unwrap_or(i64::MAX);
        let got = self.wait(async move { gate.leg(&task, commit.as_deref(), leg_ms, job).await });
        match got {
            Ok(checks_api::ChecksLeg::Verdict(v)) => ChecksLeg::Verdict(ChecksVerdict { ok: v.ok, comment: v.comment }),
            Ok(checks_api::ChecksLeg::Pending) => ChecksLeg::Pending,
            Ok(checks_api::ChecksLeg::Interrupted(reason)) => ChecksLeg::Interrupted(Some(interrupt_of(reason))),
            // A round that died with nothing measured is asked again, never passed.
            Ok(checks_api::ChecksLeg::Nothing) | Err(_) => ChecksLeg::Interrupted(None),
        }
    }
    fn running_count(&self) -> usize {
        self.gate().map_or(0, |gate| gate.running_count())
    }
    fn cancel(&self, task_id: &str) -> bool {
        let Some(gate) = self.gate().filter(|gate| gate.is_running(task_id)) else { return false };
        let task = task_id.to_string();
        self.runtime.spawn(async move { gate.cancel(&task).await });
        true
    }
}

impl FlowChecks for Host {
    fn stopping(&self) -> bool {
        self.brakes().is_none_or(|b| b.stopping())
    }
    fn own_checks(&self, cwd: &str) -> Vec<ReviewCheck> {
        checks_api::own_review_checks(Path::new(cwd)).into_iter().map(|c| ReviewCheck { name: c.name, cmd: c.cmd }).collect()
    }
    fn has_touched_tests(&self, cwd: &str) -> bool {
        checks_api::has_touched_tests(Path::new(cwd))
    }
    fn is_mac_only_diff(&self, cwd: &str) -> bool {
        {
            let base = topics_server_core::work_branch::of(Path::new(cwd));
            checks_api::is_mac_only_diff(Path::new(cwd), &[&format!("origin/{base}"), &base])
        }
    }
    fn run(&self, batch: &LocalRun<'_>, lane: &dyn Lane, news: &mut dyn FnMut(usize, CheckNews)) -> Result<Vec<CheckRun>, Interrupt> {
        let Some(brakes) = self.brakes() else { return Err(Interrupt::Shutdown) };
        let checks: Vec<cp::ReviewCheck> = batch.checks.iter().map(|c| cp::ReviewCheck { name: c.name.clone(), cmd: c.cmd.clone() }).collect();
        let signal = checks_api::Cancel::default();
        let (done, told) = mpsc::channel::<(usize, CheckNews)>();
        let doing = done.clone();
        let opts = checks_api::RoundOpts {
            cwd: batch.cwd.into(),
            signal: Some(signal.clone()),
            task_id: Some(batch.task_id.to_string()),
            commit: batch.commit.map(str::to_string),
            memory_floor: self.floor(),
            on_step: Some(Arc::new(move |i, state| {
                let _ = doing.send((i, CheckNews::Doing(state)));
            })),
            on_progress: Some(Arc::new(move |run, i, _| {
                if let Ok(run) = reshape!(run) {
                    let _ = done.send((i, CheckNews::Over(run)));
                }
            })),
            ..Default::default()
        };
        let round = self.runtime.spawn(async move { checks_api::run_review_checks(&brakes, &checks, opts).await });
        // The progress is written here, on the thread the flow runs on. The
        // channel closes when the round drops its options.
        loop {
            if lane.interrupted().is_some() {
                signal.cancel();
            }
            match told.recv_timeout(Duration::from_millis(200)) {
                Ok((i, said)) => news(i, said),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        let runs = match self.wait(round) {
            Ok(Ok(Ok(runs))) => runs,
            Ok(Ok(Err(stopped))) => return Err(interrupt_of(stopped.0)),
            // A round that broke measured nothing.
            _ => return Err(Interrupt::Shutdown),
        };
        if let Some(interrupt) = lane.interrupted() {
            return Err(interrupt);
        }
        runs.iter()
            .map(|r| reshape!(r))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| {
                eprintln!("[checks] {}: rows unreadable: {e}", batch.task_id);
                Interrupt::Shutdown
            })
    }
    fn swap_interrupted(&self, task_id: &str, commit: Option<&str>) -> bool {
        self.interruption_count(task_id, commit) > 0
    }
    fn interruption_count(&self, task_id: &str, commit: Option<&str>) -> usize {
        self.brakes().map_or(0, |b| b.delivery_interruptions(task_id, commit) as usize)
    }
    fn forget_delivery(&self, task_id: &str) {
        if let Some(brakes) = self.brakes() {
            brakes.forget_delivery(task_id);
        }
    }
    fn verdict_of(&self, runs: &[CheckRun], expected: usize) -> String {
        let rows = Self::rows(runs);
        if rows.len() != runs.len() {
            return "unknown".into();
        }
        checks_api::checks_verdict(&rows, Some(expected)).as_str().into()
    }
    fn queue_skips_realign(&self, mode: QueueMode) -> bool {
        mode == QueueMode::On
    }
    fn delegated_to_queue(&self, runs: &[CheckRun], expected: usize, mode: QueueMode) -> bool {
        let (Some(words), rows) = (self.words(), Self::rows(runs)) else { return false };
        let queue = match mode {
            QueueMode::On => checks_api::MergeQueue::On,
            QueueMode::Off => checks_api::MergeQueue::Off,
            QueueMode::Unknown => checks_api::MergeQueue::Unknown,
        };
        rows.len() == runs.len() && checks_api::unmeasured_delegated_to_queue(&*words, &rows, expected, queue)
    }
    fn format_comment(&self, runs: &[CheckRun], commit: Option<&str>) -> String {
        self.words().map_or_else(String::new, |w| checks_api::format_checks_comment(&*w, &Self::rows(runs), commit))
    }
    fn format_thread_summary(&self, runs: &[CheckRun], _commit: Option<&str>) -> String {
        self.words().map_or_else(String::new, |w| checks_api::format_checks_thread_summary(&*w, &Self::rows(runs)))
    }
    fn format_wait(&self, progress: Option<&Progress>, total: usize, checks: &[ReviewCheck], elapsed_ms: i64) -> String {
        let checks: Vec<cp::ReviewCheck> = checks.iter().map(|c| cp::ReviewCheck { name: c.name.clone(), cmd: c.cmd.clone() }).collect();
        let done = progress.and_then(|p| i64::try_from(p.done).ok());
        let total = i64::try_from(total).unwrap_or(0);
        self.words().map_or_else(String::new, |w| checks_api::format_checks_wait(&*w, done, &checks, total, elapsed_ms))
    }
    fn supersede_earlier_rounds(&self, cwd: &str, task_id: &str) {
        let Some(review) = self.words().filter(|_| !quiet()) else { return };
        let (cwd, task) = (cwd.to_string(), task_id.to_string());
        let base = topics_server_core::work_branch::of(Path::new(&cwd));
        let done = self.wait(async move { ci_api::supersede_earlier_rounds(&*review.github(), &cwd, &task, &base).await });
        if let Ok(done) = done {
            done.problems.iter().for_each(|p| eprintln!("[checks] {task_id}: {p}"));
        }
    }
    fn ci_not_measured(&self, check: &ReviewCheck, reason: &str, transient: bool) -> CheckRun {
        let asked = ci::ReviewCheck { name: check.name.clone(), cmd: check.cmd.clone() };
        let row = ci_api::ci_not_measured(&asked, reason, &ci_api::RowContext::default(), None, transient);
        reshape!(row).unwrap_or_else(|_| CheckRun { name: check.name.clone(), cmd: check.cmd.clone(), not_measured: true, transient, tail: reason.into(), ..Default::default() })
    }
    fn ci_remeasurable(&self, rows: &[CheckRun]) -> bool {
        let read: Vec<ci::CheckRun> = rows.iter().filter_map(|r| reshape!(r).ok()).collect();
        read.len() == rows.len() && ci_api::ci_remeasurable(&read)
    }
    fn ci_row_of_this_head(&self, row: CheckRun, check: &ReviewCheck, commit: &str) -> CheckRun {
        let asked = ci::ReviewCheck { name: check.name.clone(), cmd: check.cmd.clone() };
        let same: Result<CheckRun, String> = reshape!(&row).and_then(|read: ci::CheckRun| reshape!(ci_api::ci_row_of_this_head(read, &asked, Some(commit))));
        same.unwrap_or_else(|error| self.ci_not_measured(check, &format!("the CI row is unreadable: {error}"), true))
    }
    fn ci_evidence(&self, ask: &CiAsk<'_>, lane: &dyn Lane, on_wait: &mut dyn FnMut(CiLinks)) -> Option<Result<Vec<CheckRun>, CiFailure>> {
        // The evidence pushes the branch and opens a draft: not from a quiet copy.
        let review = self.words().filter(|_| !quiet())?;
        let brakes = self.brakes()?;
        let checks: Vec<ci::ReviewCheck> = ask.checks.iter().map(|c| ci::ReviewCheck { name: c.name.clone(), cmd: c.cmd.clone() }).collect();
        let branch = self.desk().ok().and_then(|desk| desk.delivery_ref(ask.task_id)).map(|found| found.branch);
        let input = ci_api::CiInput { cwd: ask.cwd.into(), sha: ask.sha.into(), task_id: ask.task_id.into(), checks, branch, on_fault: None };
        let cancelled = Arc::new(AtomicBool::new(false));
        let (links, heard) = mpsc::channel::<CiLinks>();
        let mut wait = ci_api::AwaitCi::new(review.github(), review.clone(), {
            let cancelled = cancelled.clone();
            Arc::new(move || brakes.stopping() || cancelled.load(Ordering::SeqCst))
        });
        wait.on_wait = Some(Arc::new(move |found: ci_api::CiWaitLinks| {
            let _ = links.send(CiLinks { pr_url: found.pr_url, run_url: found.run_url });
        }));
        let asked = self.runtime.spawn(async move { ci_api::await_ci_evidence(&input, &wait).await });
        loop {
            if lane.interrupted().is_some() {
                cancelled.store(true, Ordering::SeqCst);
            }
            match heard.recv_timeout(Duration::from_millis(200)) {
                Ok(found) => on_wait(found),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        Some(match self.wait(asked) {
            Ok(Ok(Ok(rows))) => rows.iter().map(|r| reshape!(r)).collect::<Result<Vec<_>, _>>().map_err(CiFailure::Error),
            Ok(Ok(Err(_))) => Err(CiFailure::Interrupted(lane.interrupted().unwrap_or(Interrupt::Shutdown))),
            Ok(Err(error)) => Err(CiFailure::Error(error.to_string())),
            Err(error) => Err(CiFailure::Error(error)),
        })
    }
    /// Best effort and behind the delivery, which does not wait for a download.
    fn attach_card_evidence(&self, task_id: &str, sha: &str, cwd: &str) {
        let Some(review) = self.words() else { return };
        let pictures = card_pictures(&review);
        let (task, sha, cwd) = (task_id.to_string(), sha.to_string(), cwd.to_string());
        self.runtime.spawn(async move { pictures.attach(&task, Some((&sha, &cwd)), None).await });
    }
    fn gate_free_delivery(&self, task_id: &str, _project_id: &str, _cwd: &str, runs: &mut Vec<CheckRun>) -> Option<bool> {
        let model = self.read(|db| db.query_row("SELECT model FROM tasks WHERE id = ?1", [task_id], |r| r.get::<_, Option<String>>(0)).optional());
        let free = match &model {
            Ok(model) => is_free_task_model(model.as_ref().and_then(Option::as_deref)),
            // An unreadable card is not passed on a guess.
            Err(_) => true,
        };
        if !free {
            return None;
        }
        runs.push(CheckRun {
            name: "paid verifier".into(),
            cmd: "free-gate".into(),
            not_measured: true,
            tail: "not wired: server-agents-around free gate (no paid model reads the diff of a free model on this server)".into(),
            code: Some(1),
            ..Default::default()
        });
        Some(false)
    }
}
