//! The review side of the land flows: CI phase, review sweep, scheduled review,
//! checks gate and checks. Neighbours are asked of the registry when needed.
//! Where a port has no error, a missing neighbour gets the answer that does
//! not land, and a line in the log.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;

use serde_json::{json, Value};
use topics_server_agents_around::api as around;
use topics_server_agents_around::ports::{FreeGateBoard, PaidRuntimes};
use topics_server_agents_around::shared_ports::SharedRules;
use topics_server_fleet::nodes::mem_signal::MemSignal;
use topics_server_landing::ports::flow::*;
use topics_server_metering::api as metering;
use topics_server_metering::review::ports::{ReviewDoors, ReviewPolicy};
use topics_server_review::api::checks::{self as checks_api, Brakes, ChecksGate, ReviewSweep};
use topics_server_review::api::ci::{self as ci_api, CiPhase, Spawn, Spawned};
use topics_server_review::api::evidence as evidence_api;
use topics_server_review::ports::checks as cp;
use topics_server_review::ports::ci;
use topics_server_shared::shared::{ask_class, comment_author, workflow};
use topics_server_tasks::pure::{board_base, board_contract, board_questions};

use super::super::review::{on_board, ReviewHost};
use super::*;

const PHASE: &str = "server-review::CiPhase";
const SWEEP: &str = "server-review::ReviewSweep";
const GATE: &str = "server-review::checks::gate::ChecksGate";
const BRAKES: &str = "server-review::checks::brakes::Brakes";
const REVIEW: &str = "server-app::wire::review::ReviewHost";
const POLL: Duration = Duration::from_millis(50);

pub(super) struct ReviewPorts {
    host: LandingHost,
    booted_at: i64,
}

/// The first neighbour without which a land cannot be decided.
pub(super) fn missing(host: &LandingHost) -> Option<String> {
    let absent = |found: bool, name: &str| (!found).then(|| name.to_string());
    absent(host.find::<CiPhase>(PHASE).is_ok(), PHASE)
        .or_else(|| absent(host.find::<ReviewSweep>(SWEEP).is_ok(), SWEEP))
        .or_else(|| absent(host.find::<ChecksGate>(GATE).is_ok(), GATE))
        .or_else(|| absent(host.find::<Brakes>(BRAKES).is_ok(), BRAKES))
        .or_else(|| absent(host.find::<ReviewHost>(REVIEW).is_ok(), REVIEW))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

fn field(card: &Value, name: &str) -> Option<String> {
    card.get(name).and_then(Value::as_str).map(str::to_owned)
}

fn sweep_task(card: &Value) -> Option<cp::SweepTask> {
    Some(cp::SweepTask {
        id: field(card, "id")?,
        project_id: field(card, "projectId")?,
        delivery_commit: field(card, "deliveryCommit"),
        delivery_branch: field(card, "deliveryBranch"),
        human_ask: field(card, "humanAsk"),
        checks_state: field(card, "checksState"),
        checks_commit: field(card, "checksCommit"),
        created_at: field(card, "createdAt").unwrap_or_default(),
        land_intent: field(card, "landIntent"),
    })
}

fn gate_interrupt(reason: checks_api::InterruptReason) -> Interrupt {
    match reason {
        checks_api::InterruptReason::Shutdown => Interrupt::Shutdown,
        checks_api::InterruptReason::Swap => Interrupt::Swap,
        checks_api::InterruptReason::Cancelled => Interrupt::Cancelled,
    }
}

fn gate_failure(interrupt: Interrupt) -> checks_api::RunFailure {
    checks_api::RunFailure::Interrupted(checks_api::ChecksInterrupted(match interrupt {
        Interrupt::Shutdown => checks_api::InterruptReason::Shutdown,
        Interrupt::Swap => checks_api::InterruptReason::Swap,
        Interrupt::Cancelled => checks_api::InterruptReason::Cancelled,
    }))
}

struct GateLane(checks_api::ChecksLane);

impl Lane for GateLane {
    fn release(&self) {
        self.0.release();
    }
    fn interrupted(&self) -> Option<Interrupt> {
        self.0.signal.is_cancelled().then_some(Interrupt::Cancelled)
    }
}

/// `gh` and git of the CI readers, on the landing's runner.
struct Programs(Arc<BoundedRunner>);

impl Spawn for Programs {
    fn run<'a, 'b, 'c, 'future>(&'a self, argv: &'b [String], cwd: &'c str, cap_ms: u64) -> Pin<Box<dyn Future<Output = Spawned> + Send + 'future>>
    where
        'a: 'future,
        'b: 'future,
        'c: 'future,
        Self: 'future,
    {
        let (runner, argv, cwd) = (self.0.clone(), argv.to_vec(), cwd.to_string());
        Box::pin(async move {
            let ran = tokio::task::spawn_blocking(move || {
                let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
                runner.run(&Command { argv: &argv, cwd: Some(&cwd), timeout: Duration::from_millis(cap_ms), ..Default::default() })
            });
            match ran.await {
                Ok(out) => Spawned { code: i64::from(out.code), out: out.stdout, err: out.stderr },
                Err(e) => Spawned { code: 1, out: String::new(), err: e.to_string() },
            }
        })
    }
}

/// The rules `review_scheduled` borrows from other crates.
struct Policy;

impl ReviewPolicy for Policy {
    fn person_place(&self, path: &str, extra: &[Value]) -> Option<String> {
        // A board path that cannot be read makes every file a person's.
        let Ok(extra) = extra.iter().map(|v| reshape!(v => PersonPath)).collect::<Result<Vec<_>, _>>() else { return Some("unreadable person paths".into()) };
        topics_server_landing::auto_merge::person_place(path, &extra)
    }
    fn same_commit(&self, a: Option<&str>, b: Option<&str>) -> bool {
        topics_server_landing::api::same_commit(a, b)
    }
    fn person_spoke_since_review(&self, review_at: Option<&str>, thread: &[metering::ReplayComment]) -> bool {
        if let Some(since) = review_at.filter(|a| !a.is_empty()) {
            return thread.iter().any(|c| self.is_person_speech(c) && c.created_at.as_deref().is_some_and(|at| !at.is_empty() && at >= since));
        }
        thread
            .iter()
            .rev()
            .filter(|c| self.is_thread_speech(c))
            .find(|c| !["system", "dispatcher", "verifier"].contains(&self.comment_author_kind(c.author.as_deref().unwrap_or("")).as_str()))
            .is_some_and(|c| self.is_person_speech(c))
    }
    fn asks_only_approval(&self, text: &str) -> bool {
        workflow::asks_only_approval(&super::super::shared::SharedPorts, text)
    }
    fn effective_reviewer_covers(&self, covers: &[String]) -> Vec<String> {
        workflow::effective_reviewer_covers(covers)
    }
    fn person_ask_classes(&self) -> Vec<String> {
        ask_class::PERSON_ASK_CLASSES.iter().map(|c| c.to_string()).collect()
    }
    fn is_thread_speech(&self, comment: &metering::ReplayComment) -> bool {
        board_questions::is_thread_speech(comment.kind.as_deref())
    }
    fn is_person_speech(&self, comment: &metering::ReplayComment) -> bool {
        board_questions::is_person_speech(comment.kind.as_deref(), comment.author.as_deref(), Some(comment.quiet))
    }
    fn comment_author_kind(&self, author: &str) -> String {
        comment_author::comment_author_label(Some(author)).kind.as_str().to_string()
    }
    fn real_data_rule(&self) -> String {
        topics_server_dispatcher::resume_rules::REAL_DATA_RULE.to_string()
    }
    fn newest_claude_id(&self, family: &str) -> String {
        topics_server_native_agent::access::newest_claude_id(family)
    }
}

/// The flow's doors as `server-metering` asks for them. `metering` blocks.
struct Doors<'a> {
    inner: &'a dyn ScheduledDoors,
    person_paths: Vec<Value>,
}

impl ReviewDoors for Doors<'_> {
    fn files(&mut self, _: &metering::ScheduledReviewCard) -> Result<Option<Vec<String>>, String> {
        self.inner.files()
    }
    fn person_paths(&mut self, _: &str) -> Vec<Value> {
        self.person_paths.clone()
    }
    fn inspect(&mut self, _: &metering::ScheduledReviewCard, files: &[String]) -> Result<metering::InspectionReport, String> {
        reshape!(&self.inner.inspect(files)?)
    }
    fn false_main_claims(&mut self, _: &metering::ScheduledReviewCard) -> Result<Option<Vec<String>>, String> {
        self.inner.false_main_claims()
    }
    fn on_main(&mut self, _: &metering::ScheduledReviewCard) -> Result<Option<bool>, String> {
        self.inner.on_main()
    }
    fn bounced_before(&mut self, _: &metering::ScheduledReviewCard) -> Option<String> {
        self.inner.bounced_before()
    }
    fn sense(&mut self, _: &metering::ScheduledReviewCard, files: &[String], options: Option<&metering::SenseOptions>) -> Result<metering::SenseVerdict, String> {
        let options = options.map(serde_json::to_value).transpose().map_err(|e| e.to_string())?;
        reshape!(&self.inner.sense(files, options.as_ref())?)
    }
    fn covers(&mut self, _: &str) -> Vec<String> {
        self.inner.covers()
    }
    fn diff_chunks(&mut self, _: &metering::ScheduledReviewCard) -> Result<Option<u32>, String> {
        Ok(self.inner.diff_chunks()?.map(|n| u32::try_from(n).unwrap_or(u32::MAX)))
    }
    fn reads_threads(&self) -> bool {
        true
    }
    fn thread(&mut self, _: &metering::ScheduledReviewCard) -> Result<Option<Vec<metering::ThreadLine>>, String> {
        serde_json::from_value(self.inner.thread()).map_err(|e| e.to_string())
    }
    fn record(&mut self, entry: metering::OutcomeRecord) -> Result<(), String> {
        let outcome = entry.outcome.as_str().to_string();
        self.inner.record(&OutcomeRecord { task_id: entry.task_id, commit: entry.commit, outcome, reason: entry.reason, at: entry.at });
        Ok(())
    }
    fn turn_is_live(&mut self, _: &metering::ScheduledReviewCard) -> bool {
        self.inner.turn_is_live()
    }
    fn decided_since(&mut self, _: &metering::ScheduledReviewCard) -> bool {
        self.inner.decided_since()
    }
    fn bounce(&mut self, _: &metering::ScheduledReviewCard, why: &str) -> bool {
        self.inner.bounce(why)
    }
    fn answer(&mut self, _: &metering::ScheduledReviewCard, text: &str) -> bool {
        self.inner.answer(text)
    }
    fn clear(&mut self, _: &metering::ScheduledReviewCard, note: &str) {
        self.inner.clear(note);
    }
    fn land(&mut self, _: &metering::ScheduledReviewCard) -> bool {
        self.inner.land().unwrap_or_else(|e| {
            self.inner.log(&format!("[scheduled-review] land not asked: {e}"));
            false
        })
    }
    fn close(&mut self, _: &metering::ScheduledReviewCard, proof: &str) -> bool {
        self.inner.close(proof)
    }
    fn close_with_proof(&mut self, _: &metering::ScheduledReviewCard, proof: &str) -> bool {
        self.inner.close_with_proof(proof)
    }
    fn stamp(&mut self, _: &metering::ScheduledReviewCard, at_iso: &str) {
        self.inner.stamp(at_iso);
    }
    fn log(&mut self, line: &str) {
        self.inner.log(line);
    }
}

impl ReviewPorts {
    pub(super) fn new(host: LandingHost) -> Self {
        Self { host, booted_at: now_ms() }
    }

    /// The neighbour, or a line in the log that says why the answer holds the land.
    fn neighbour<T: std::any::Any + Send + Sync>(&self, name: &str) -> Option<Arc<T>> {
        self.host.find::<T>(name).map_err(|e| eprintln!("[land] {e}: the land is held")).ok()
    }

    /// Work Bun does not wait for.
    fn spawn(&self, work: impl Future<Output = ()> + Send + 'static) {
        match &self.host.runtime {
            Some(runtime) => {
                runtime.spawn(work);
            }
            None => eprintln!("[land] background work not started: no runtime"),
        }
    }

    fn phase<T: Send>(&self, ask: impl FnOnce(Arc<CiPhase>) -> Pin<Box<dyn Future<Output = T> + Send>>) -> Result<T, String> {
        let phase = self.host.find::<CiPhase>(PHASE)?;
        self.host.wait(ask(phase))
    }

    fn github(&self) -> Result<Arc<ci_api::Gh>, String> {
        let app = self.host.app.upgrade().ok_or("the app is gone")?;
        Ok(Arc::new(ci_api::Gh { spawn: Arc::new(Programs(self.host.runner.clone())), home: app.root.to_string_lossy().into_owned() }))
    }

    fn system(&self) -> metering::HostSystem {
        let root = topics_server_native_agent::host::facts::worktree_root(&self.host.ctx.db);
        metering::HostSystem { scratch: Path::new(&root).join("_scratch"), claude: self.host.runner.which("claude") }
    }

    /// `serverChecksMemoryFloor`: the samples of the fleet, the floor of the `*` board.
    fn memory_floor(&self) -> Option<checks_api::MemoryFloor> {
        let signal = self.neighbour::<MemSignal>("server-fleet::nodes::mem_signal::MemSignal")?;
        let (held, swap, db) = (signal.clone(), signal, self.host.ctx.db.clone());
        Some(checks_api::server_checks_memory_floor(
            Arc::new(move || reshape!(&held.held()).ok()),
            Arc::new(move || reshape!(&swap.swap()).ok()),
            Arc::new(move || {
                let written = db.read_blocking(|db| {
                    db.query_row("SELECT checks_mem_floor_gb FROM board_settings WHERE project_id = '*'", [], |r| r.get::<_, Option<f64>>(0)).optional()
                });
                Some(topics_server_prompt::memory_gate::checks_mem_floor_gb(written.ok()?.flatten()))
            }),
            Arc::new(|| {
                let cores = std::thread::available_parallelism().map_or(1, |n| n.get()) as f64;
                topics_server_fleet::machine::host::load_average().map(|load| load / cores)
            }),
            self.booted_at,
        ))
    }

    /// Runs `work` on the runtime while this thread watches the lane, which
    /// cannot leave it: `stop` is called once the lane says so.
    fn watched<T: Send + 'static, E>(&self, lane: &dyn Lane, stop: &dyn Fn(), events: mpsc::Receiver<E>, on_event: &mut dyn FnMut(E), work: impl Future<Output = T> + Send + 'static) -> Result<T, String> {
        let handle = self.host.runtime.as_ref().ok_or("no runtime to run on")?.spawn(work);
        while !handle.is_finished() {
            match events.recv_timeout(POLL) {
                Ok(event) => on_event(event),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => std::thread::sleep(POLL),
            }
            if lane.interrupted().is_some() {
                stop();
            }
        }
        events.try_iter().for_each(on_event);
        self.host.wait(handle)?.map_err(|e| e.to_string())
    }

    /// The card and the words of its thread, as the free gate reads them.
    fn free_gate_card(&self, task_id: &str) -> Result<(around::FreeGateTask, Vec<Option<String>>), String> {
        let id = task_id.to_string();
        self.host
            .ctx
            .db
            .read_blocking(move |db| {
                let task = db.query_row("SELECT text, description, model FROM tasks WHERE id = ?1", [&id], |r| {
                    Ok(around::FreeGateTask { id: id.clone(), text: r.get(0)?, description: r.get(1)?, model: r.get(2)? })
                })?;
                let mut said = db.prepare("SELECT content FROM task_comments WHERE task_id = ?1 ORDER BY created_at, rowid")?;
                let comments = said.query_map([&id], |r| r.get::<_, Option<String>>(0))?.collect::<Result<Vec<_>, _>>()?;
                Ok((task, comments))
            })
            .map_err(|e| e.to_string())
    }
}

impl FlowCiPhase for ReviewPorts {
    fn land_then_measure(&self, project_id: &str, task_id: &str) -> Option<LandingTicket> {
        // Without the phase `enter` answers for it, and holds.
        let (project, task) = (project_id.to_string(), task_id.to_string());
        let ticket = self.phase(move |p| Box::pin(async move { p.land_then_measure(&project, &task, &ci::LandOptions::default()).await })).ok()??;
        // The phase took the land: an unreadable receipt must not queue a second one.
        Some(serde_json::from_value(ticket.clone()).unwrap_or_else(|_| LandingTicket {
            task_id: task_id.to_string(),
            phase: topics_server_landing::api::LandingPhase::Failed,
            ahead: 0,
            queued_at: String::new(),
            settled_at: None,
            error: Some(ticket.get("error").and_then(Value::as_str).map_or_else(|| ticket.to_string(), str::to_string)),
            outcome: None,
            reason: None,
        }))
    }

    /// `true` when the phase cannot be asked: nobody lands behind its back.
    fn enter(&self, project_id: &str, task_id: &str, forced: bool, automatic: bool) -> bool {
        let (project, task) = (project_id.to_string(), task_id.to_string());
        let options = ci::LandOptions { recheck: automatic, force: forced };
        self.phase(move |p| Box::pin(async move { p.enter_ci_phase(&project, &task, &options).await })).unwrap_or_else(|e| {
            eprintln!("[land] {task_id} not landed: {e}");
            true
        })
    }

    fn pending(&self, project_id: &str) -> Vec<String> {
        self.neighbour::<CiPhase>(PHASE).map_or_else(Vec::new, |p| p.pending(project_id))
    }

    fn board_mode(&self, project_id: &str) -> String {
        let project = project_id.to_string();
        let mode = self.phase(move |p| Box::pin(async move { p.board_ci_mode(&project).await }));
        match mode {
            Ok(ci_api::CiMode::Off) => "off",
            Ok(ci_api::CiMode::Before) => "before",
            Ok(ci_api::CiMode::After) => "after",
            // Never "off": that would read as "no CI to wait for".
            Err(e) => {
                eprintln!("[land] CI mode of {project_id}: {e}");
                "after"
            }
        }
        .to_string()
    }

    fn bounce_red(&self, project_id: &str, task_id: &str) -> Result<bool, String> {
        let (project, task) = (project_id.to_string(), task_id.to_string());
        self.phase(move |p| Box::pin(async move { p.bounce_red(&project, &task).await }))?
    }

    fn after_delivery(&self, project_id: &str, task_id: &str) -> Result<(), String> {
        let (project, task) = (project_id.to_string(), task_id.to_string());
        self.phase(move |p| Box::pin(async move { p.after_delivery(&project, &task).await }))?
    }

    fn landed_on_main(&self, card: &Card) -> bool {
        let task = ci::Task(card.0.clone());
        self.phase(move |p| Box::pin(async move { p.landed_on_main(&task).await })).unwrap_or_else(|e| {
            eprintln!("[land] not known to be on main: {e}");
            false
        })
    }

    fn bounce_with_reason(&self, project_id: &str, task_id: &str, reason: &str, as_what: &str) -> bool {
        let how = match as_what {
            "red" => ci_api::BounceAs::Red,
            "scheduled" => ci_api::BounceAs::Scheduled,
            "answer" => ci_api::BounceAs::Answer,
            "no-outcome" => ci_api::BounceAs::NoOutcome,
            other => {
                eprintln!("[land] {task_id} not sent back: unknown kind {other}");
                return false;
            }
        };
        let (project, task, why) = (project_id.to_string(), task_id.to_string(), reason.to_string());
        self.phase(move |p| Box::pin(async move { p.bounce_with_reason(&project, &task, &why, how).await })).unwrap_or_else(|e| {
            eprintln!("[land] {task_id} not sent back: {e}");
            false
        })
    }

    fn return_to_ci_phase(&self, project_id: &str, task_id: &str) {
        let Some(phase) = self.neighbour::<CiPhase>(PHASE) else { return };
        let (project, task) = (project_id.to_string(), task_id.to_string());
        self.spawn(async move {
            phase.return_to_ci_phase(&project, &task).await;
        });
    }

    fn red_comment_of(&self, task_id: &str) -> Result<Option<String>, String> {
        let task = task_id.to_string();
        self.phase(move |p| Box::pin(async move { p.red_comment_of(&task).await }))
    }

    fn sweep_after_land(&self) {
        let Some(phase) = self.neighbour::<CiPhase>(PHASE) else { return };
        self.spawn(async move { phase.sweep_after_land().await });
    }
}

impl FlowReview for ReviewPorts {
    fn unmeasured_in_review(&self, card: &Value) -> bool {
        sweep_task(card).is_some_and(|t| checks_api::unmeasured_in_review(&t))
    }

    fn remeasure_in_review(&self, card: &Value) {
        let (Some(sweep), Some(task)) = (self.neighbour::<ReviewSweep>(SWEEP), sweep_task(card)) else { return };
        // The slot is taken here, before anyone asks `has_free_slot` again.
        let measure = self.host.within(|| sweep.remeasure_in_review(task));
        self.spawn(async move {
            if let Err(e) = measure.await {
                eprintln!("[review-sweep] {e}");
            }
        });
    }

    fn is_measuring(&self, task_id: &str) -> bool {
        self.neighbour::<ReviewSweep>(SWEEP).is_none_or(|s| s.is_measuring(task_id))
    }

    fn has_free_slot(&self) -> bool {
        self.neighbour::<ReviewSweep>(SWEEP).is_some_and(|s| s.has_free_slot())
    }

    /// `true` (the card stays where it is) when nobody could look.
    fn probe_conflict(&self, card: &Value) -> bool {
        let (Some(sweep), Some(task)) = (self.neighbour::<ReviewSweep>(SWEEP), sweep_task(card)) else { return true };
        self.host.wait(async move { sweep.probe_conflict(&task).await }).and_then(|found| found).unwrap_or_else(|e| {
            eprintln!("[review-sweep] conflict not probed: {e}");
            true
        })
    }

    fn order_for_sweep(&self, rows: Vec<Value>) -> Vec<Value> {
        let order = checks_api::order_for_sweep(rows.iter().filter_map(sweep_task).collect());
        let mut left: Vec<Option<Value>> = rows.into_iter().map(Some).collect();
        let mut sorted: Vec<Value> = order
            .iter()
            .filter_map(|t| left.iter_mut().find(|row| row.as_ref().is_some_and(|r| r["id"] == t.id.as_str())).and_then(Option::take))
            .collect();
        sorted.extend(left.into_iter().flatten());
        sorted
    }

    fn ask_ci_to_run_again(&self, card: &Value) {
        let Some(review) = self.neighbour::<ReviewHost>(REVIEW) else { return };
        let Ok(github) = self.github() else { return };
        let events = self.host.ctx.events.clone();
        let ask = ci_api::CiRerunAsk { board: review.clone(), lands: review.clone(), github, store: review, publish: Arc::new(move |frame| events.publish(frame)) };
        let task = ci::Task(card.clone());
        self.spawn(async move { ask.ask(&task).await });
    }

    fn ci_verdict_missing(&self, card: &Value) -> bool {
        card["checksState"] == "unknown"
            && card["checks"].as_array().is_some_and(|rows| {
                rows.iter().any(|r| r["cmd"].as_str().is_some_and(board_contract::is_ci_evidence_check) && r["notMeasured"] == true && r["skipped"] != true)
            })
    }

    fn is_agent_working(&self, dispatch_state: Option<&str>) -> bool {
        board_base::is_agent_working(dispatch_state)
    }

    /// Without brakes or samples the machine is taken for full.
    fn memory_brake_holds(&self) -> bool {
        let (Some(brakes), Some(floor)) = (self.neighbour::<Brakes>(BRAKES), self.memory_floor()) else { return true };
        brakes.memory_brake_holds(Some(&floor))
    }

    fn note_stale_checks(&self, task_id: &str, checks_commit: Option<&str>, delivery_commit: &str) {
        let Some(review) = self.neighbour::<ReviewHost>(REVIEW) else { return };
        let (task, checked, delivered) = (task_id.to_string(), checks_commit.map(str::to_string), delivery_commit.to_string());
        self.spawn(async move { ci::Rounds::note_stale_checks(review.as_ref(), &task, checked.as_deref(), &delivered).await });
    }

    fn open_question(&self, human_ask: Option<&str>, last_agent: Option<&str>) -> Option<String> {
        let review = self.neighbour::<ReviewHost>(REVIEW)?;
        Some(evidence_api::open_question_of(review.as_ref(), human_ask, last_agent)).filter(|q| !q.is_empty())
    }

    fn ask_is_agents_own(&self, human_ask: Option<&str>, by: Option<&str>) -> bool {
        evidence_api::ask_is_agents_own(human_ask, by)
    }

    fn classify_ask(&self, question: &str, class: Option<&str>) -> String {
        let Some(review) = self.neighbour::<ReviewHost>(REVIEW) else { return "person".into() };
        let (question, class) = (question.to_string(), class.map(str::to_string));
        let owner = self.host.wait(async move { evidence_api::classify_ask(review.as_ref(), review.as_ref(), &question, class.as_deref()).await });
        match owner {
            Ok(evidence_api::AskOwner::Agent) => "agent",
            _ => "person",
        }
        .into()
    }

    fn technical_ask_note(&self, question: &str) -> String {
        evidence_api::technical_ask_note(question)
    }
}

impl FlowScheduled for ReviewPorts {
    fn due(&self, card: &ScheduledCard, now_ms: i64, minutes: i64, immediate: bool, no_delivery: bool) -> bool {
        match reshape!(card => metering::ScheduledReviewCard) {
            Ok(card) => metering::scheduled_review_due(&card, now_ms as f64, minutes as f64, metering::DueOptions { immediate, no_delivery }),
            Err(e) => {
                eprintln!("[scheduled-review] {}: card unreadable: {e}", card.id);
                false
            }
        }
    }

    fn review(&self, card: &ScheduledCard, doors: &dyn ScheduledDoors) -> Result<String, String> {
        let card: metering::ScheduledReviewCard = reshape!(card)?;
        // Read first: a pass that cannot know which paths need a person does not run.
        let person_paths = doors.person_paths()?.iter().map(|p| serde_json::to_value(p).map_err(|e| e.to_string())).collect::<Result<Vec<_>, _>>()?;
        let mut adapter = Doors { inner: doors, person_paths };
        Ok(metering::review_scheduled(&card, &mut adapter, &Policy, now_ms()).as_str().to_string())
    }

    fn in_ci_phase(&self, card: &Value) -> bool {
        field(card, "landIntent").is_some_and(|i| !i.is_empty()) || field(card, "stage").as_deref() == Some("ci")
    }

    fn inspect(&self, repo: &str, task_id: &str, commit: &str, files: &[String]) -> Result<Value, String> {
        let report = metering::inspect_delivery(Path::new(repo), task_id, commit, files, &self.system())?;
        serde_json::to_value(report).map_err(|e| e.to_string())
    }

    fn false_main_claims(&self, repo: &str, thread: &[Value]) -> Result<Option<Vec<String>>, String> {
        let comments = thread.iter().map(|v| reshape!(v => metering::ReplayComment)).collect::<Result<Vec<_>, _>>()?;
        let words = metering::delivery_claim_words(&comments, &Policy);
        Ok(metering::false_main_claims(Path::new(repo), &words, &self.system()))
    }

    fn on_main(&self, repo: &str, commit: &str) -> Result<Option<bool>, String> {
        Ok(metering::is_on_main(Path::new(repo), commit, &self.system()))
    }

    fn delivery_diff(&self, repo: &str, commit: &str) -> Option<String> {
        metering::delivery_diff(Path::new(repo), commit, &self.system())
    }

    fn split_diff(&self, diff: &str) -> Option<Vec<String>> {
        metering::split_diff(diff, None)
    }

    fn diff_is_clipped(&self, diff: &str) -> bool {
        metering::diff_is_clipped(diff)
    }

    fn run_sense(&self, ask: &SenseAsk<'_>) -> Result<Value, String> {
        let nonce = metering::new_sense_nonce().ok_or("no random nonce for the reviewer")?;
        let input = metering::SenseInput {
            title: ask.title.into(),
            description: ask.description.into(),
            thread: ask.thread.into(),
            human_ask: ask.human_ask.into(),
            diff: ask.diff.into(),
            nonce: nonce.clone(),
            options: ask.options.map(|v| reshape!(v)).transpose()?,
        };
        let prompt = metering::build_sense_prompt(&input, &Policy);
        let chosen = |at: usize| ask.reviewer_models.get(at).filter(|m| !m.is_empty()).cloned();
        let model = metering::sense_model_for(ask.card_model, &metering::SenseModels { primary: chosen(0), fallback: chosen(1) }, &Policy);
        let verdict = metering::run_sense(&prompt, &model, Path::new(ask.cwd), &nonce, &self.system());
        serde_json::to_value(verdict).map_err(|e| e.to_string())
    }

    fn thread_lines(&self, thread: &[Value]) -> Value {
        // An unreadable comment makes the whole thread unreadable, never a shorter one.
        match thread.iter().map(|v| reshape!(v => metering::ReplayComment)).collect::<Result<Vec<_>, _>>() {
            Ok(comments) => serde_json::to_value(metering::thread_lines_of(&comments, &Policy)).unwrap_or(Value::Null),
            Err(e) => json!({ "unreadable": e }),
        }
    }

    fn thread_as_text(&self, thread: &[Value]) -> String {
        let kind = |c: &Value| ReviewPolicy::comment_author_kind(&Policy, c["author"].as_str().unwrap_or(""));
        thread.iter().map(|c| format!("{}: {}", kind(c), c["content"].as_str().unwrap_or(""))).collect::<Vec<_>>().join("\n\n")
    }
}

impl FlowGate for ReviewPorts {
    fn forget(&self, task_id: &str) {
        if let Some(gate) = self.neighbour::<ChecksGate>(GATE) {
            gate.forget(task_id);
        }
    }

    fn is_running(&self, task_id: &str) -> bool {
        self.neighbour::<ChecksGate>(GATE).is_none_or(|g| g.is_running(task_id))
    }

    fn has_verdict_for(&self, task_id: &str, commit: Option<&str>) -> bool {
        self.neighbour::<ChecksGate>(GATE).is_some_and(|g| g.verdict_for(task_id, commit))
    }

    fn leg(&self, task_id: &str, commit: Option<&str>, leg_ms: u64, run: GateRun) -> ChecksLeg {
        let Some(gate) = self.neighbour::<ChecksGate>(GATE) else { return ChecksLeg::Interrupted(None) };
        let (task, commit) = (task_id.to_string(), commit.map(str::to_string));
        let leg_ms = i64::try_from(leg_ms).unwrap_or(i64::MAX);
        let leg = self.host.wait(async move {
            gate.leg(&task, commit.as_deref(), leg_ms, move |lane| async move {
                match tokio::task::spawn_blocking(move || run(&GateLane(lane))).await {
                    Ok(Ok(v)) => Ok(Some(checks_api::ChecksVerdict { ok: v.ok, comment: v.comment })),
                    Ok(Err(interrupt)) => Err(gate_failure(interrupt)),
                    Err(e) => Err(checks_api::RunFailure::Failed(e.to_string())),
                }
            })
            .await
        });
        match leg {
            Ok(checks_api::ChecksLeg::Verdict(v)) => ChecksLeg::Verdict(ChecksVerdict { ok: v.ok, comment: v.comment }),
            Ok(checks_api::ChecksLeg::Pending) => ChecksLeg::Pending,
            Ok(checks_api::ChecksLeg::Interrupted(reason)) => ChecksLeg::Interrupted(Some(gate_interrupt(reason))),
            // A round that died measured nothing.
            Ok(checks_api::ChecksLeg::Nothing) => ChecksLeg::Interrupted(None),
            Err(e) => {
                eprintln!("[checks] leg of {task_id}: {e}");
                ChecksLeg::Interrupted(None)
            }
        }
    }

    fn running_count(&self) -> usize {
        self.neighbour::<ChecksGate>(GATE).map_or(usize::MAX, |g| g.running_count())
    }

    fn cancel(&self, task_id: &str) -> bool {
        let Some(gate) = self.neighbour::<ChecksGate>(GATE) else { return false };
        let running = gate.is_running(task_id);
        let task = task_id.to_string();
        if let Err(e) = self.host.wait(async move { gate.cancel(&task).await }) {
            eprintln!("[checks] cancel of {task_id}: {e}");
            return false;
        }
        running
    }
}

fn check_rows(rows: &[CheckRun]) -> Result<Vec<cp::CheckRun>, String> {
    rows.iter().map(|v| reshape!(v)).collect()
}

fn unreadable_row(name: &str, cmd: &str, why: &str) -> CheckRun {
    let code = i64::from(board_contract::NOT_MEASURED_EXIT);
    CheckRun { name: name.into(), cmd: cmd.into(), ok: false, code: Some(code), not_measured: true, tail: why.into(), ..CheckRun::default() }
}

fn merge_queue(mode: QueueMode) -> checks_api::MergeQueue {
    match mode {
        QueueMode::On => checks_api::MergeQueue::On,
        QueueMode::Off => checks_api::MergeQueue::Off,
        QueueMode::Unknown => checks_api::MergeQueue::Unknown,
    }
}

impl FlowChecks for ReviewPorts {
    fn stopping(&self) -> bool {
        self.neighbour::<Brakes>(BRAKES).is_none_or(|b| b.stopping())
    }

    fn own_checks(&self, cwd: &str) -> Vec<ReviewCheck> {
        let own = checks_api::own_review_checks(Path::new(cwd));
        own.into_iter().map(|c| ReviewCheck { name: c.name, cmd: c.cmd }).collect()
    }

    fn has_touched_tests(&self, cwd: &str) -> bool {
        checks_api::has_touched_tests(Path::new(cwd))
    }

    fn is_mac_only_diff(&self, cwd: &str) -> bool {
        checks_api::is_mac_only_diff(Path::new(cwd), &["origin/main", "main"])
    }

    fn run(&self, batch: &LocalRun<'_>, lane: &dyn Lane, progress: &mut dyn FnMut(usize)) -> Result<Vec<CheckRun>, Interrupt> {
        // Nothing can be measured without these: cut, never a verdict.
        let Some(brakes) = self.neighbour::<Brakes>(BRAKES) else { return Err(Interrupt::Shutdown) };
        let checks = batch.checks.iter().map(|v| reshape!(v => cp::ReviewCheck)).collect::<Result<Vec<_>, _>>().map_err(|_| Interrupt::Cancelled)?;
        let cancel = checks_api::Cancel::default();
        if lane.interrupted().is_some() {
            return Err(Interrupt::Cancelled);
        }
        let (tx, rx) = mpsc::channel();
        let opts = checks_api::RoundOpts {
            cwd: PathBuf::from(batch.cwd),
            task_id: Some(batch.task_id.into()),
            commit: batch.commit.map(str::to_string),
            signal: Some(cancel.clone()),
            memory_floor: self.memory_floor(),
            on_progress: Some(Arc::new(move |_: &cp::CheckRun, index, _| {
                let _ = tx.send(index);
            })),
            ..Default::default()
        };
        let work = async move { checks_api::run_review_checks(&brakes, &checks, opts).await };
        let ran = self.watched(lane, &|| cancel.cancel(), rx, &mut |i| progress(i), work);
        let runs = match ran {
            Ok(Ok(runs)) => runs,
            Ok(Err(cut)) => return Err(gate_interrupt(cut.0)),
            Err(e) => {
                eprintln!("[checks] round of {} stopped: {e}", batch.task_id);
                return Err(Interrupt::Cancelled);
            }
        };
        if let Some(interrupt) = lane.interrupted() {
            return Err(interrupt);
        }
        runs.iter().map(|v| reshape!(v)).collect::<Result<Vec<_>, _>>().map_err(|_| Interrupt::Cancelled)
    }

    fn swap_interrupted(&self, task_id: &str, commit: Option<&str>) -> bool {
        self.neighbour::<Brakes>(BRAKES).is_some_and(|b| b.delivery_interruptions(task_id, commit) > 0)
    }

    /// Zero when unknown: a high count would let the CI stand in for the local check.
    fn interruption_count(&self, task_id: &str, commit: Option<&str>) -> usize {
        self.neighbour::<Brakes>(BRAKES).map_or(0, |b| b.delivery_interruptions(task_id, commit) as usize)
    }

    fn forget_delivery(&self, task_id: &str) {
        if let Some(brakes) = self.neighbour::<Brakes>(BRAKES) {
            brakes.forget_delivery(task_id);
        }
    }

    fn verdict_of(&self, runs: &[CheckRun], expected: usize) -> String {
        check_rows(runs).map_or_else(|_| "unknown".into(), |rows| checks_api::checks_verdict(&rows, Some(expected)).as_str().into())
    }

    fn queue_skips_realign(&self, mode: QueueMode) -> bool {
        checks_api::queue_skips_realign(merge_queue(mode))
    }

    fn delegated_to_queue(&self, runs: &[CheckRun], expected: usize, mode: QueueMode) -> bool {
        let (Some(words), Ok(rows)) = (self.neighbour::<ReviewHost>(REVIEW), check_rows(runs)) else { return false };
        checks_api::unmeasured_delegated_to_queue(words.as_ref(), &rows, expected, merge_queue(mode))
    }

    fn format_comment(&self, runs: &[CheckRun], commit: Option<&str>) -> String {
        match (self.neighbour::<ReviewHost>(REVIEW), check_rows(runs)) {
            (Some(words), Ok(rows)) => checks_api::format_checks_comment(words.as_ref(), &rows, commit),
            _ => not_wired("server-review::format_checks_comment"),
        }
    }

    fn format_thread_summary(&self, runs: &[CheckRun], _commit: Option<&str>) -> String {
        match (self.neighbour::<ReviewHost>(REVIEW), check_rows(runs)) {
            (Some(words), Ok(rows)) => checks_api::format_checks_thread_summary(words.as_ref(), &rows),
            _ => not_wired("server-review::format_checks_thread_summary"),
        }
    }

    fn format_wait(&self, progress: Option<&Progress>, total: usize, checks: &[ReviewCheck], elapsed_ms: i64) -> String {
        let checks: Result<Vec<cp::ReviewCheck>, String> = checks.iter().map(|v| reshape!(v)).collect();
        match (self.neighbour::<ReviewHost>(REVIEW), checks) {
            (Some(words), Ok(checks)) => {
                let done = progress.map(|p| p.done as i64);
                checks_api::format_checks_wait(words.as_ref(), done, &checks, total as i64, elapsed_ms)
            }
            _ => not_wired("server-review::format_checks_wait"),
        }
    }

    fn supersede_earlier_rounds(&self, cwd: &str, task_id: &str) {
        let Ok(github) = self.github() else { return };
        let (cwd, task) = (cwd.to_string(), task_id.to_string());
        self.spawn(async move {
            let done = ci_api::supersede_earlier_rounds(github.as_ref(), &cwd, &task, ci_api::CI_BASE_BRANCH).await;
            for problem in done.problems {
                eprintln!("[ci-supersede] {task}: {problem}");
            }
        });
    }

    fn ci_not_measured(&self, check: &ReviewCheck, reason: &str, transient: bool) -> CheckRun {
        let context = ci_api::RowContext { repo: None, pr_url: None, ms: 0 };
        reshape!(check => ci::ReviewCheck)
            .and_then(|c| reshape!(&ci_api::ci_not_measured(&c, reason, &context, None, transient)))
            .unwrap_or_else(|_| unreadable_row(&check.name, &check.cmd, reason))
    }

    fn ci_remeasurable(&self, rows: &[CheckRun]) -> bool {
        rows.iter().map(|v| reshape!(v => ci::CheckRun)).collect::<Result<Vec<_>, _>>().is_ok_and(|rows| ci_api::ci_remeasurable(&rows))
    }

    fn ci_row_of_this_head(&self, row: CheckRun, check: &ReviewCheck, commit: &str) -> CheckRun {
        let judged = reshape!(&row => ci::CheckRun)
            .and_then(|r| reshape!(check => ci::ReviewCheck).map(|c| ci_api::ci_row_of_this_head(r, &c, Some(commit))))
            .and_then(|r| reshape!(&r));
        judged.unwrap_or_else(|e| unreadable_row(&check.name, &check.cmd, &format!("CI row unreadable: {e}")))
    }

    fn ci_evidence(&self, ask: &CiAsk<'_>, lane: &dyn Lane, on_wait: &mut dyn FnMut(CiLinks)) -> Option<Result<Vec<CheckRun>, CiFailure>> {
        let (review, brakes) = (self.neighbour::<ReviewHost>(REVIEW)?, self.neighbour::<Brakes>(BRAKES)?);
        let checks = match ask.checks.iter().map(|v| reshape!(v => ci::ReviewCheck)).collect::<Result<Vec<_>, _>>() {
            Ok(checks) => checks,
            Err(e) => return Some(Err(CiFailure::Error(e))),
        };
        let github = match self.github() {
            Ok(github) => github,
            Err(e) => return Some(Err(CiFailure::Error(e))),
        };
        // A node's checkout is detached: the delivery's branch is the fallback.
        let branch = self.host.within(|| resolve_delivery_branch(&self.host, ask.task_id)).map(|found| found.branch);
        let input = ci_api::CiInput { cwd: ask.cwd.into(), sha: ask.sha.into(), task_id: ask.task_id.into(), checks, branch, on_fault: None };
        let cancelled = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::channel();
        let (flag, stops) = (cancelled.clone(), brakes.clone());
        let mut deps = ci_api::AwaitCi::new(github, review, Arc::new(move || stops.stopping() || flag.load(Ordering::SeqCst)));
        deps.on_wait = Some(Arc::new(move |links: ci_api::CiWaitLinks| {
            let _ = tx.send(links);
        }));
        let work = async move { ci_api::await_ci_evidence(&input, &deps).await };
        let ran = self.watched(lane, &|| cancelled.store(true, Ordering::SeqCst), rx, &mut |l: ci_api::CiWaitLinks| on_wait(CiLinks { pr_url: l.pr_url, run_url: l.run_url }), work);
        Some(match ran {
            Ok(Ok(rows)) => rows.iter().map(|v| reshape!(v)).collect::<Result<Vec<_>, _>>().map_err(CiFailure::Error),
            Ok(Err(_)) if brakes.stopping() => Err(CiFailure::Interrupted(Interrupt::Shutdown)),
            Ok(Err(_)) => Err(CiFailure::Interrupted(Interrupt::Cancelled)),
            Err(e) => Err(CiFailure::Error(e)),
        })
    }

    fn attach_card_evidence(&self, task_id: &str, sha: &str, cwd: &str) {
        let Some(review) = self.neighbour::<ReviewHost>(REVIEW) else { return };
        let pictures = ci_api::CardPictures {
            board: review.clone(),
            pictures: review,
            spawn: Arc::new(Programs(self.host.runner.clone())),
            media: topics_server_core::dirs::topics_home().join("media"),
        };
        let (task, sha, cwd) = (task_id.to_string(), sha.to_string(), cwd.to_string());
        self.spawn(async move { pictures.attach(&task, Some((&sha, &cwd)), None).await });
    }

    /// A card written by a free model is read by a paid one. `Some(false)`
    /// whenever that cannot be done.
    fn gate_free_delivery(&self, task_id: &str, project_id: &str, cwd: &str, runs: &mut Vec<CheckRun>) -> Option<bool> {
        let refused = |runs: &mut Vec<CheckRun>, why: String| {
            runs.push(unreadable_row("paid verifier", "free-gate", &why));
            Some(false)
        };
        let (task, comments) = match self.free_gate_card(task_id) {
            Ok(card) => card,
            Err(e) => return refused(runs, format!("card unreadable: {e}")),
        };
        if !topics_server_shared::shared::free_models::is_free_task_model(task.model.as_deref()) {
            return None;
        }
        let gate = Verifiers { ports: self, project: project_id };
        let (title, description) = (task.text.clone(), task.description.clone());
        let verify = |_: &str, cwd: &str, _: &str, _: Option<&str>| around::billed_free_gate_verdict(&gate, cwd, &title, description.as_deref());
        let mut own = Vec::new();
        match around::gate_free_delivery(Some((&task, &comments)), cwd, &mut own, &SharedRules, &gate, &verify) {
            Ok(passed) => {
                runs.extend(own.into_iter().map(|r| CheckRun {
                    name: r.name.into(),
                    cmd: r.cmd.into(),
                    ok: r.ok,
                    code: Some(i64::from(r.code)),
                    ms: i64::try_from(r.ms).unwrap_or(i64::MAX),
                    timed_out: r.timed_out,
                    tail: r.tail,
                    ..CheckRun::default()
                }));
                Some(passed)
            }
            Err(e) => refused(runs, e),
        }
    }
}

struct Verifiers<'a> {
    ports: &'a ReviewPorts,
    project: &'a str,
}

impl FreeGateBoard for Verifiers<'_> {
    fn add_comment(&self, task_id: &str, content: &str) -> Result<(), String> {
        let board = self.ports.host.find::<Board>("server-tasks::TaskService")?;
        let args = topics_server_tasks::AddCommentArgs { task_id: task_id.into(), author: "system".into(), content: content.into(), kind: Some("comment".into()), ..Default::default() };
        self.ports.host.within(|| on_board(board, move |svc| svc.add_comment(&args).map(drop)))
    }
    fn set_model(&self, task_id: &str, model: Option<&str>) -> Result<(), String> {
        let board = self.ports.host.find::<Board>("server-tasks::TaskService")?;
        let args: topics_server_tasks::UpdateArgs =
            reshape!(&json!({ "taskId": task_id, "actor": "agent", "by": "system", "projectId": self.project, "patch": { "model": model } }))?;
        self.ports.host.within(|| on_board(board, move |svc| svc.update(&args).map(drop)))
    }
}

impl PaidRuntimes for Verifiers<'_> {
    fn diff(&self, cwd: &str) -> Result<String, String> {
        let range = format!("origin/{}...HEAD", ci_api::CI_BASE_BRANCH);
        let out = self.ports.host.runner.git(cwd, &["diff", &range], timeouts::QUERY);
        // An unreadable diff reads as empty, which the gate rejects.
        Ok(if out.code == 0 { out.stdout } else { String::new() })
    }
    /// `billedVerifiers` of `free-gate.ts`.
    fn billed_verifiers(&self) -> Vec<(String, Option<String>)> {
        let sonnet = topics_server_native_agent::access::newest_claude_id("sonnet");
        vec![("claude-code".into(), Some(sonnet.clone())), ("topics".into(), Some(sonnet)), ("codex".into(), None)]
    }
    /// A held provider fails its call, and the next one is asked.
    fn is_held(&self, _provider: &str) -> bool {
        false
    }
    fn is_connected(&self, provider: &str) -> bool {
        let registry = self.ports.host.find::<topics_server_providers::registry::Registry>("server-providers::registry::Registry");
        registry.and_then(|r| r.get(Some(provider))).is_ok_and(|p| p.connected())
    }
    fn complete(&self, provider: &str, model: Option<&str>, prompt: &str, timeout_ms: u64) -> Result<String, String> {
        let registry = self.ports.host.find::<topics_server_providers::registry::Registry>("server-providers::registry::Registry")?;
        let provider = registry.get(Some(provider))?;
        let message = topics_server_providers::ChatMessage { role: topics_server_providers::ChatRole::User, content: prompt.to_string() };
        let options = topics_server_providers::CompletionOptions {
            model: model.map(str::to_string),
            timeout_ms: Some(timeout_ms),
            purpose: Some("goal-judge".into()),
            ..Default::default()
        };
        let answer = self.ports.host.wait(async move { provider.complete(vec![message], options).await })?.map_err(|e| e.to_string())?;
        match answer.error {
            Some(error) => Err(error),
            None => Ok(answer.content),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(name: &str) -> (Arc<App>, PathBuf) {
        let folder = std::env::temp_dir().join(format!("wire-review-ports-{name}-{}", std::process::id()));
        let data = folder.join("data");
        std::fs::create_dir_all(&data).unwrap();
        let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
        drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
        let file = topics_server_db::database_file_path(&data, false);
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = Ctx {
            db: topics_server_core::Db::new(Some(file), [topics_server_core::SOLE_WRITER.to_string()]),
            home: folder.join("home"),
            data_dir: data,
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        (App::build(ctx, folder.clone(), 1), folder)
    }

    fn host(app: &Arc<App>) -> LandingHost {
        app.services.get::<LandingDesk>().host.clone()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn without_the_ci_phase_the_land_is_named_and_held() {
        let (app, folder) = app("no-phase");
        assert!(app.services.find::<CiPhase>().is_none(), "the review wiring registers it now: this test needs an app without it");
        let host = host(&app);
        assert_eq!(missing(&host).as_deref(), Some(PHASE));
        let held = tokio::task::spawn_blocking(move || {
            let ports = ReviewPorts::new(host);
            (ports.enter("p", "t", false, false), ports.board_mode("p"), ports.bounce_red("p", "t").is_err())
        });
        assert_eq!(held.await.unwrap(), (true, "after".to_string(), true));
        let _ = std::fs::remove_dir_all(folder);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_interrupted_round_is_never_a_verdict() {
        let (app, folder) = app("interrupted");
        let host = host(&app);
        let done = tokio::task::spawn_blocking(move || {
            let ports = ReviewPorts::new(host);
            let cut = ports.leg("t1", Some("abc"), 5_000, Box::new(|_| Err(Interrupt::Shutdown)));
            let kept = ports.has_verdict_for("t1", Some("abc"));
            let green = ports.leg("t2", Some("abc"), 5_000, Box::new(|_| Ok(ChecksVerdict { ok: true, comment: "ok".into() })));
            (cut, kept, green)
        });
        let (cut, kept, green) = done.await.unwrap();
        assert_eq!(cut, ChecksLeg::Interrupted(Some(Interrupt::Shutdown)));
        assert!(!kept);
        assert_eq!(green, ChecksLeg::Verdict(ChecksVerdict { ok: true, comment: "ok".into() }));
        let _ = std::fs::remove_dir_all(folder);
    }

    /// `#[async_trait]` by hand: this crate does not depend on `async-trait`.
    macro_rules! asynk {
        (fn $name:ident<$($lt:lifetime),*>(&$s:lifetime $me:ident $(, $arg:ident: $ty:ty)*) -> $out:ty $body:block) => {
            fn $name<$s, $($lt,)* 'future>(&$s $me $(, $arg: $ty)*) -> Pin<Box<dyn Future<Output = $out> + Send + 'future>>
            where
                $s: 'future,
                $($lt: 'future,)*
                Self: 'future,
            {
                Box::pin(async move $body)
            }
        };
    }

    /// The doors of a board whose CI phase can run; nothing here lands.
    struct OpenDoors;

    impl ci::Lands for OpenDoors {
        fn offers(&self) -> ci::Offers {
            ci::Offers { integration_repo: true, ..ci::Offers::default() }
        }
        asynk!(fn turn_is_live<'a>(&'z self, _task: &'a ci::Task) -> bool { true });
        asynk!(fn land_direct<'a, 'b, 'c>(&'z self, _p: &'a str, _t: &'b str, _o: &'c ci::LandOptions) -> Value { json!({ "error": "no" }) });
        asynk!(fn mark_land_pending<'a>(&'z self, _t: &'a str) -> () {});
        asynk!(fn when_landed<'a>(&'z self, _t: &'a str) -> Option<ci::Got<Value>> { None });
        asynk!(fn land_status<'a>(&'z self, _t: &'a str) -> Option<ci::LandStatus> { None });
        asynk!(fn try_auto_land<'a, 'b>(&'z self, _p: &'a str, _t: &'b str) -> ci::Got<()> { Err("no".into()) });
        asynk!(fn integration_repo<'a>(&'z self, _t: &'a str) -> Option<String> { None });
        asynk!(fn merge_queue_mode<'a>(&'z self, _t: &'a str) -> ci::Got<String> { Ok("unknown".into()) });
        asynk!(fn landed_by_pull_request<'a, 'b>(&'z self, _t: &'a str, _c: &'b str) -> ci::Got<bool> { Ok(false) });
        asynk!(fn files_between<'a, 'b, 'c>(&'z self, _t: &'a str, _f: &'b str, _to: &'c str) -> Option<Vec<String>> { None });
        asynk!(fn resume<'a, 'b>(&'z self, _t: &'a str, _m: &'b str) -> ci::Got<()> { Err("no".into()) });
        asynk!(fn enter_todo<'a, 'b>(&'z self, _p: &'a str, _t: &'b str) -> () {});
    }

    impl ci_api::MainCi for OpenDoors {
        asynk!(fn port<'a>(&'z self, _p: &'a str) -> Option<Arc<dyn ci_api::MainCiPort>> { None });
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_board_with_a_ci_phase_takes_the_land_in() {
        let (app, folder) = app("phase");
        let db = Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
        db.execute_batch(
            r#"PRAGMA foreign_keys = OFF;
               INSERT INTO board_settings (project_id, dispatch_auto_merge, review_checks) VALUES ('p', 1, '[{"name":"e2e","cmd":"github-ci:e2e"}]');
               INSERT INTO tasks (id, project_id, text, created_at, updated_at, delivery_branch, delivery_commit, status)
                 VALUES ('t1', 'p', 'x', 'x', 'x', 'topics/card', 'abcdef1234567', 'review');"#,
        )
        .unwrap();
        let review = app.services.get::<ReviewHost>();
        let queue = review.clone();
        app.services.put(Arc::new(CiPhase::new(ci_api::CiPhaseDeps {
            db: app.ctx.db.clone(),
            board: review.clone(),
            rounds: review.clone(),
            claims: review.clone(),
            path: review.clone(),
            lands: Arc::new(OpenDoors),
            integration: review.clone(),
            contract: review.clone(),
            models: review,
            main_ci: Arc::new(OpenDoors),
            pictures: None,
            publish: Arc::new(|_| {}),
            queue: Arc::new(move |_| queue.clone() as Arc<dyn ci::IntegrationQueue>),
            collect_ms: None,
        })));
        let host = host(&app);
        let taken = tokio::task::spawn_blocking(move || {
            let ports = ReviewPorts::new(host);
            (ports.board_mode("p"), ports.enter("p", "t1", false, false))
        });
        assert_eq!(taken.await.unwrap(), ("before".to_string(), true));
        let intent: Option<String> = db.query_row("SELECT land_intent FROM tasks WHERE id = 't1'", [], |r| r.get(0)).unwrap();
        assert!(intent.is_some());
        let _ = std::fs::remove_dir_all(folder);
    }
}
