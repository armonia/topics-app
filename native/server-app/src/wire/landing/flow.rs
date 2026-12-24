//! `server-landing::flow::Flow` over this server: the ports of the land of a card.
//!
//! Only the land a person asks for runs through it. What a checks round, the
//! review sweep, the scheduled review or the CI phase ask is refused at the door of
//! [`super::LandingDesk`], so the ports only those reach say `not wired` or give
//! the answer that leaves the card and its work where they are. Turns in flight
//! belong to the dispatcher, and there is none: a card whose turn may be live is
//! refused before the flow is entered, and no worktree or branch is ever reaped.

use std::path::Path;
use std::sync::{Arc, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::js;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_landing::api::{Flow, FlowOptions, FlowPorts, LandingState, LandingTicket};
use topics_server_landing::auto_merge::{RealignOutcome, TaskAutoMerge};
use topics_server_landing::github::same_red_redelivery::CommitFiles;
use topics_server_landing::ports::flow::*;
use topics_server_landing::ports::{Card, QueueMode, ThreadComment, ThreadRules};
use topics_server_landing::records::queue::LandingQueue;
use topics_server_review::api::ci as ci_api;
use topics_server_review::api::evidence as evidence_api;
use topics_server_tasks::pure::{board_base, board_contract, comment_author};
use topics_server_tasks::{AddCommentArgs, ReviewDecisionArgs, TaskService, UpdateArgs};
use topics_server_worktrees::api as trees;

use super::super::review::{hostname, on_board, Previews, ReviewHost};
use super::super::tasks::Board;
use super::{records, LandingDesk};
use crate::App;

const NOT_DISPATCHER: &str = "server-dispatcher::TaskDispatcher (none in the registry)";
const NOT_CHECKS: &str = "server-review checks runner behind server-landing::ports::flow::FlowChecks";
const NOT_SCHEDULED: &str = "the scheduled review behind server-landing::ports::flow::FlowScheduled";
const NOT_CI_PHASE: &str = "server-review::CiPhase";

fn not_wired(what: &str) -> String {
    format!("not wired: {what}")
}

fn said(what: &str) {
    eprintln!("[landing] {}", not_wired(what));
}

/// A shape of one module as the shape of another: same field names in JSON.
macro_rules! reshape {
    ($value:expr) => {
        serde_json::to_value($value).and_then(serde_json::from_value).map_err(|e| e.to_string())
    };
}

/// Every port of the flow. Cheap to clone.
#[derive(Clone)]
pub(super) struct Host {
    app: Weak<App>,
    /// The lanes of the lands run on plain threads: writes enter this runtime.
    runtime: tokio::runtime::Handle,
    merger: Arc<TaskAutoMerge>,
}

impl Host {
    fn app(&self) -> Result<Arc<App>, String> {
        self.app.upgrade().ok_or_else(|| "the server is closing".to_string())
    }

    fn find<T: std::any::Any + Send + Sync>(&self) -> Option<Arc<T>> {
        self.app.upgrade()?.services.find::<T>()
    }

    fn board(&self) -> Result<Arc<Board>, String> {
        self.find::<Board>().ok_or_else(|| not_wired("server-tasks (no board)"))
    }

    fn desk(&self) -> Result<Arc<LandingDesk>, String> {
        self.find::<LandingDesk>().ok_or_else(|| not_wired("server-landing::LandingDesk"))
    }

    fn entered<T>(&self, work: impl FnOnce() -> T) -> T {
        let _inside = self.runtime.enter();
        work()
    }

    fn wait<T: Send>(&self, work: impl std::future::Future<Output = T> + Send) -> Result<T, String> {
        std::thread::scope(|scope| scope.spawn(|| self.runtime.block_on(work)).join()).map_err(|_| "the work stopped".to_string())
    }

    fn change<T: Send + 'static>(&self, change: impl FnOnce(&TaskService) -> topics_server_tasks::Result<T> + Send + 'static) -> Result<T, String> {
        let board = self.board()?;
        self.entered(|| on_board(board, change))
    }

    fn sql(&self, query: &'static str, values: Vec<Option<String>>) -> Result<(), String> {
        self.change(move |svc| Ok(svc.db.execute(query, rusqlite::params_from_iter(values)).map(drop)?))
    }

    fn read<T>(&self, query: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, String> {
        self.app()?.ctx.db.read_blocking(query).map_err(|e| e.to_string())
    }

    /// The `running` attempts of a card, or an agent said to be working on it.
    /// An unreadable card or table counts as live.
    pub(super) fn turn_may_be_live(&self, task_id: &str) -> bool {
        let found = self.read(|db| {
            let state: Option<Option<String>> = db.query_row("SELECT dispatch_state FROM tasks WHERE id = ?", [task_id], |r| r.get(0)).optional()?;
            let running: i64 = db.query_row("SELECT COUNT(*) FROM task_attempts WHERE task_id = ? AND state = 'running'", [task_id], |r| r.get(0))?;
            Ok((state.flatten(), running))
        });
        found.map_or(true, |(state, running)| running > 0 || board_base::is_agent_working(state.as_deref()))
    }

    /// `boardCiMode`: `off` unless the board lands itself and declares a CI check.
    pub(super) fn ci_mode(&self, project_id: &str) -> Result<String, String> {
        let rules = self.read(|db| Ok(topics_server_tasks::side::cards::workflow::read_workflow_rules(db, project_id)))?.map_err(|e| e.to_string())?;
        if rules.ci_phase == "off" {
            return Ok("off".into());
        }
        let settings = FlowCards::board_settings(self, project_id)?;
        let phased = settings.dispatch_auto_merge && settings.review_checks.iter().any(|c| board_contract::is_ci_evidence_check(&c.cmd));
        Ok(if phased { rules.ci_phase.to_string() } else { "off".into() })
    }
}

/// The flow over `host`, with the lanes of the desk.
pub(super) fn build(host: Host, queue: LandingQueue) -> Arc<Flow> {
    let shared = Arc::new(host);
    let ports = FlowPorts {
        store: shared.clone(),
        cards: shared.clone(),
        attempts: shared.clone(),
        dispatcher: None,
        host: shared.clone(),
        ci: shared.clone(),
        review: shared.clone(),
        scheduled: shared.clone(),
        thread_rules: shared.clone(),
        gate: shared.clone(),
        checks: shared.clone(),
        router: shared,
    };
    Flow::new(ports, FlowOptions::default(), queue)
}

pub(super) fn host(app: Weak<App>, runtime: tokio::runtime::Handle, merger: Arc<TaskAutoMerge>) -> Host {
    Host { app, runtime, merger }
}

impl FlowStore for Host {
    /// The statements the flow writes here touch tables nobody else writes.
    fn with(&self, work: &mut dyn FnMut(&Connection)) {
        let opened = self.app().and_then(|app| {
            let file: String = app
                .ctx
                .db
                .read_blocking(|c| c.query_row("SELECT file FROM pragma_database_list WHERE name = 'main'", [], |r| r.get(0)))
                .map_err(|e| e.to_string())?;
            let db = Connection::open_with_flags(file, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE).map_err(|e| e.to_string())?;
            db.busy_timeout(Duration::from_secs(10)).map_err(|e| e.to_string())?;
            Ok(db)
        });
        match opened {
            Ok(db) => work(&db),
            Err(error) => eprintln!("[landing] database: {error}"),
        }
    }
}

impl FlowCards for Host {
    fn get(&self, task_id: &str, project_id: Option<&str>) -> Option<CardBundle> {
        let board = self.board().map_err(|e| eprintln!("[landing] {e}")).ok()?;
        let found = board.read(|svc| svc.get(task_id, project_id)).map_err(|e| eprintln!("[landing] card {task_id}: {e}")).ok()??;
        reshape!(found).map_err(|e| eprintln!("[landing] card {task_id}: {e}")).ok()
    }
    /// A card in review is never sent back to its agent: nothing can resume one, so
    /// it would sit in progress with nobody on it. The land says why instead.
    fn retract(&self, change: &Retraction<'_>) -> Result<Value, String> {
        if change.status == "in_progress" && FlowCards::get(self, change.task_id, None).is_none_or(|b| b.task["status"] == "review") {
            let why = change.status_reason.unwrap_or("the land stopped");
            return Err(not_wired(&format!("server-dispatcher::TaskDispatcher::resume, so the card stays in review ({why})")));
        }
        let args: UpdateArgs = reshape!(json!({
            "taskId": change.task_id, "actor": "human", "by": "system", "projectId": change.project_id,
            "statusReason": change.status_reason, "patch": { "status": change.status },
        }))?;
        reshape!(self.change(move |svc| svc.update(&args))?)
    }
    fn add_comment(&self, note: &FlowNote<'_>) -> Result<(), String> {
        let args: AddCommentArgs = reshape!(note)?;
        self.change(move |svc| svc.add_comment(&args).map(drop))
    }
    fn set_land_intent(&self, task_id: &str, who: Option<&str>) -> Result<(), String> {
        let board = self.board()?;
        self.entered(|| records::set_land_intent(&board, task_id, who, false)).map(drop)
    }
    fn ask_person(&self, project_id: &str, task_id: &str, human_ask: &str) -> Result<Value, String> {
        let args: UpdateArgs = reshape!(json!({
            "taskId": task_id, "actor": "human", "by": "system", "projectId": project_id, "patch": { "humanAsk": human_ask },
        }))?;
        reshape!(self.change(move |svc| svc.update(&args))?)
    }
    fn settle_landed(&self, task_id: &str, reason: &str) -> Result<Option<Value>, String> {
        let board = self.board()?;
        self.entered(|| records::run_on(&board, &records::own_readers(&board), |r| r.settle_landed(task_id, None, reason)))
    }
    fn approve(&self, task_id: &str, project_id: &str, by: &str) -> Result<Value, String> {
        let args = ReviewDecisionArgs { task_id: task_id.into(), by: by.into(), decision: "approve".into(), project_id: Some(project_id.into()), ..Default::default() };
        reshape!(self.change(move |svc| svc.review_decision(&args))?)
    }
    fn clear_checks_commit(&self, task_id: &str) -> Result<(), String> {
        let id = task_id.to_string();
        self.change(move |svc| svc.clear_checks_commit(&id).map(drop))
    }
    fn record_checks(&self, record: &ChecksRecord<'_>) -> Result<Value, String> {
        let args = serde_json::to_value(record).map_err(|e| e.to_string())?;
        reshape!(self.change(move |svc| svc.record_checks(&args))?)
    }
    fn board_settings(&self, project_id: &str) -> Result<BoardSettings, String> {
        let board = self.board()?;
        reshape!(board.read(|svc| svc.get_board_settings(project_id)).map_err(|e| e.to_string())?)
    }
    fn workflow_rules(&self, project_id: &str) -> Result<WorkflowRules, String> {
        let rules = self.read(|db| Ok(topics_server_tasks::side::cards::workflow::read_workflow_rules(db, project_id)))?.map_err(|e| e.to_string())?;
        Ok(WorkflowRules {
            person_paths: reshape!(&rules.person_paths)?,
            reviewer_models: rules.reviewer_models.values().filter_map(|m| m.as_str().map(str::to_string)).collect(),
            reviewer_covers: rules.reviewer_covers,
            scheduled_review_minutes: rules.scheduled_review_minutes,
        })
    }
    /// Only the sweep asks, and the sweep is refused at the desk.
    fn list_review(&self) -> Vec<Value> {
        said("server-landing::LandingDesk::sweep_auto_land");
        Vec::new()
    }
    /// The boot pass on the lights is review's: one owner.
    fn clear_stale_checks_runs(&self) -> Result<Vec<String>, String> {
        Ok(Vec::new())
    }
    fn mark_review_person(&self, task_id: &str, commit: &str) -> Result<(), String> {
        self.sql("UPDATE tasks SET ai_review_person_commit = ? WHERE id = ?", vec![Some(commit.into()), Some(task_id.into())])
    }
    fn stamp_review_pass(&self, task_id: &str, at: &str) -> Result<(), String> {
        self.sql("UPDATE tasks SET ai_review_reminded_at = ? WHERE id = ?", vec![Some(at.into()), Some(task_id.into())])
    }
}

impl FlowAttempts for Host {
    fn list(&self, task_id: &str) -> Result<Vec<Attempt>, String> {
        self.read(|db| {
            db.prepare("SELECT id, state, topic_id FROM task_attempts WHERE task_id = ? ORDER BY idx")?
                .query_map([task_id], |r| Ok(Attempt { id: r.get(0)?, state: r.get(1)?, topic_id: r.get(2)? }))?
                .collect()
        })
    }
    /// A card with a running attempt never enters the flow, so nothing closes one.
    fn finish(&self, _id: &str, _state: &str, _commit: Option<&str>, _error: &str) -> Result<(), String> {
        Err(not_wired(NOT_DISPATCHER))
    }
}

impl FlowHost for Host {
    fn auto_merge(&self) -> Option<Arc<dyn topics_server_landing::ports::flow::Merger>> {
        Some(self.merger.clone())
    }
    fn broadcast(&self, frame: Value) {
        if let Ok(app) = self.app() {
            app.ctx.events.publish(frame);
        }
    }
    fn broadcast_topic(&self, _topic_id: &str, frame: Value) {
        self.broadcast(frame);
    }
    fn log(&self, line: &str) {
        eprintln!("{line}");
    }
    fn hostname(&self) -> String {
        hostname().unwrap_or_default()
    }
    fn spawn(&self, job: Job) {
        let runtime = self.runtime.clone();
        self.runtime.spawn_blocking(move || {
            let _inside = runtime.enter();
            job();
        });
    }
    fn after(&self, delay: Duration, job: Job) {
        let runtime = self.runtime.clone();
        self.runtime.spawn(async move {
            tokio::time::sleep(delay).await;
            runtime.spawn_blocking(job);
        });
    }
    fn integration_repo(&self, task_id: &str) -> Option<String> {
        self.desk().ok()?.delivery_ref(task_id).map(|found| found.repo_path)
    }
    /// Not wired: `server-landing::LandingDesk::capture_delivery`.
    fn capture_delivery(&self, _task_id: &str) -> Result<(), String> {
        Err(not_wired("server-landing::LandingDesk::capture_delivery"))
    }
    fn kill_agent_tree(&self, _session_key: &str) {
        said(NOT_DISPATCHER);
    }
    fn abort_turn(&self, _session_key: &str, _cause: &str) {
        said(NOT_DISPATCHER);
    }
    fn mark_land_pending(&self, task_id: &str) -> Result<(), String> {
        let (id, at) = (task_id.to_string(), js::iso_time(js::now_ms()));
        self.change(move |svc| svc.record_landing_state(&id, "unlanded", &at, false))
    }
    fn teardown_preview(&self, task_id: &str) -> Result<(), String> {
        let previews = self.find::<Previews>().ok_or_else(|| not_wired("server-review::preview::PreviewManager"))?;
        self.wait(previews.teardown(task_id))
    }
    /// The worktree and the branch of a landed card stay: who is in them cannot be
    /// told. An error here would send a merged card back to its agent.
    fn reap_after_land(&self, task_id: &str, _outcome: &str) -> Result<(), String> {
        eprintln!("[landing] {task_id}: worktree kept, {}", not_wired(NOT_DISPATCHER));
        Ok(())
    }
    fn sweep_remote_delivery(&self, _project_id: &str, _task_id: &str, _comment: &str, _cwd: &str, _landed: Option<&str>) -> Result<(), String> {
        Err(not_wired("server-landing remote delivery cleanup (pull request and origin branch)"))
    }
    /// `ask` is left to the landing audit, which is armed.
    fn stamp_landing(&self, task_id: &str, verdict: &str) -> Result<(), String> {
        if serde_json::from_value::<LandingState>(Value::String(verdict.to_string())).is_err() {
            return Ok(());
        }
        let (id, verdict, at) = (task_id.to_string(), verdict.to_string(), js::iso_time(js::now_ms()));
        self.change(move |svc| svc.record_landing_state(&id, &verdict, &at, true))
    }
    fn confirm_landed_on_main(&self, repo: &str, commit: &str) -> Option<Result<Option<bool>, String>> {
        let repo = Path::new(repo);
        Some(Ok(trees::commit_is_ancestor(repo, commit, &trees::integration_branch(repo))))
    }
    fn already_landed_proof(&self, repo: &str, task_id: &str, commit: &str) -> Option<Result<Option<String>, String>> {
        let at = Path::new(repo);
        let main_ref = trees::published_main_ref(at);
        if trees::commit_is_ancestor(at, commit, &main_ref) == Some(true) {
            return Some(Ok(Some(commit.to_string())));
        }
        let board = match self.board() {
            Ok(board) => board,
            Err(error) => return Some(Err(error)),
        };
        let merge = topics_server_tasks::side::runs::diff_range::landed_merge_range(&*board, repo, task_id, Some(&main_ref));
        let sha = merge.and_then(|found| found.range.split("..").nth(1).map(str::to_string));
        Some(Ok(sha.filter(|sha| !sha.is_empty() && trees::commit_is_ancestor(at, commit, sha) == Some(true))))
    }
    fn delivery_files(&self, task_id: &str, commit: &str) -> Option<Result<Option<Vec<String>>, String>> {
        let review = self.find::<ReviewHost>()?;
        Some(self.wait(topics_server_review::ports::evidence::DeliveryFiles::files(&*review, task_id, commit)).and_then(|found| found))
    }
    /// Nobody counts the open turns of the server.
    fn live_turns(&self, _inside_land: bool) -> Option<Result<u64, String>> {
        Some(Err(not_wired(NOT_DISPATCHER)))
    }
    /// Not wired: `tasks-git.ts` own commit files. The only reader closes a card on
    /// an empty branch, so "cannot tell" keeps the card open.
    fn own_commit_files(&self, _cwd: &str) -> Result<Option<usize>, String> {
        Err(not_wired("server-tasks::own_commit_files"))
    }
    fn release_after_land(&self, _repo: &str, _commit: &str) {
        said("server-system-around release to production after a land");
    }
    fn release_main(&self, _repo: &str, _commit: Option<&str>) -> Result<Release, String> {
        Err(not_wired("server-system-around::requestMainRelease"))
    }
    fn push_main_after_land(&self, repo: &str) -> Option<Option<String>> {
        let failed = |why: String| Some(Some(why));
        let sweeps = self.app().ok().and_then(|app| super::sweeps::Sweeps::of(&app));
        let Some(sweeps) = sweeps else { return failed(not_wired("server-tasks (no board)")) };
        match self.entered(|| topics_server_agents_around::services::main_on_origin::push_main_to_origin(&*sweeps, repo, None)) {
            Ok(topics_server_agents_around::services::main_on_origin::MainPush::Ok { .. }) => Some(None),
            Ok(topics_server_agents_around::services::main_on_origin::MainPush::Failed { reason }) => failed(reason),
            Err(error) => failed(error),
        }
    }
    fn is_server_repo(&self, repo: &str) -> bool {
        let Ok(app) = self.app() else { return false };
        matches!((std::fs::canonicalize(repo), std::fs::canonicalize(&app.root)), (Ok(a), Ok(b)) if a == b)
    }
    fn queue_mode(&self, task_id: &str) -> QueueMode {
        self.desk().map_or(QueueMode::Unknown, |desk| desk.merge_queue_mode(task_id))
    }
    fn main_red_stop(&self, project_id: &str) -> Result<Option<String>, String> {
        let review = self.find::<ReviewHost>().ok_or_else(|| not_wired("server-review (main CI)"))?;
        self.wait(async move {
            match ci_api::MainCi::port(&*review, project_id).await {
                Some(port) => ci_api::main_red_stop(&*port, js::now_ms()).await,
                None => Ok(None),
            }
        })?
    }
    fn sight_ok_hold(&self, card: Option<&CardBundle>, task_id: &str, project_id: &str) -> Result<Option<String>, String> {
        let Some(card) = card else { return Ok(None) };
        let review = self.find::<ReviewHost>().ok_or_else(|| not_wired("server-review (the sight ok)"))?;
        let held: evidence_api::HoldCard = reshape!(card)?;
        let enabled = {
            let board = self.board()?;
            board.read(|svc| svc.get_board_settings(project_id)).map_err(|e| e.to_string())?["delegateSightOk"] == json!(true)
        };
        let approvers = evidence_api::approvers_from(std::env::var("TOPICS_SIGHT_OK_APPROVERS").ok().as_deref());
        let trace = |given: &evidence_api::DelegatedSightOk| {
            let marker = format!("[verdict:{}]", given.verdict_id.as_deref().unwrap_or(&given.reviewer));
            if card.comments.iter().any(|c| c["kind"] == "review-note" && c["content"].as_str().is_some_and(|t| t.contains(&marker))) {
                return Ok(());
            }
            let proofs: Vec<&str> = given.proofs.iter().map(|p| p.rsplit('/').next().unwrap_or_default()).collect();
            let note = AddCommentArgs {
                task_id: task_id.into(),
                project_id: Some(project_id.into()),
                author: "system".into(),
                kind: Some("review-note".into()),
                content: format!(
                    "{}: ha rivisto {}, verdetto «unire», prove: {} {marker}", // allow-italian: text a person reads
                    topics_server_agents_around::services::sight_ok_delegation::DELEGATED_NOTE_HEAD,
                    given.reviewer,
                    proofs.join(", "),
                ),
                ..Default::default()
            };
            self.change(move |svc| svc.add_comment(&note).map(drop))
        };
        let delegation = evidence_api::Delegation { enabled, trace: Some(&trace) };
        let hold = self.wait(evidence_api::sight_ok_hold_of(&*review, Some(&held), task_id, Some(&*review), &approvers, Some(delegation)))?;
        Ok(hold.map(str::to_string))
    }
    /// Only the automatic land asks: no delegation is the stricter answer.
    fn sight_delegated(&self, _task_id: &str, _project_id: &str) -> bool {
        false
    }
    /// Only a checks round asks, and none starts.
    fn realign_for_checks(&self, _task_id: &str) -> Option<Result<RealignOutcome, String>> {
        Some(Err(not_wired("server-landing::LandingDesk::run_checks_gate")))
    }
    fn commits_since(&self, _cwd: &str, _since: &str) -> Option<Vec<CommitFiles>> {
        None
    }
}

impl FlowCiPhase for Host {
    fn land_then_measure(&self, _project_id: &str, _task_id: &str) -> Option<LandingTicket> {
        None
    }
    /// A board with a CI phase is refused at the desk: nothing is put in one.
    fn enter(&self, _project_id: &str, _task_id: &str, _forced: bool, _automatic: bool) -> bool {
        false
    }
    fn pending(&self, _project_id: &str) -> Vec<String> {
        Vec::new()
    }
    /// An unreadable rule reads `off`, as in Bun; the desk asks [`Host::ci_mode`].
    fn board_mode(&self, project_id: &str) -> String {
        self.ci_mode(project_id).unwrap_or_else(|_| "off".into())
    }
    fn bounce_red(&self, _project_id: &str, _task_id: &str) -> Result<bool, String> {
        Err(not_wired(NOT_CI_PHASE))
    }
    fn after_delivery(&self, _project_id: &str, _task_id: &str) -> Result<(), String> {
        Err(not_wired(NOT_CI_PHASE))
    }
    fn landed_on_main(&self, card: &Card) -> bool {
        if card.0["landingState"] != "landed" {
            return false;
        }
        let Some(id) = card.0["id"].as_str() else { return false };
        self.read(|db| db.query_row("SELECT landing_witnessed FROM tasks WHERE id = ?", [id], |r| r.get::<_, Option<i64>>(0)).optional())
            .is_ok_and(|w| w.flatten() == Some(1))
    }
    fn bounce_with_reason(&self, _project_id: &str, _task_id: &str, _reason: &str, _as_what: &str) -> bool {
        said(NOT_CI_PHASE);
        false
    }
    fn return_to_ci_phase(&self, _project_id: &str, _task_id: &str) {
        said(NOT_CI_PHASE);
    }
    fn red_comment_of(&self, _task_id: &str) -> Result<Option<String>, String> {
        Err(not_wired(NOT_CI_PHASE))
    }
    fn sweep_after_land(&self) {
        said(NOT_CI_PHASE);
    }
}

impl FlowReview for Host {
    /// Nothing here can queue a measure: the land of an unmeasured delivery is
    /// refused with its reason, and no land decision is left waiting for a bar.
    fn unmeasured_in_review(&self, _card: &Value) -> bool {
        false
    }
    fn remeasure_in_review(&self, _card: &Value) {
        said(NOT_CHECKS);
    }
    fn is_measuring(&self, _task_id: &str) -> bool {
        false
    }
    fn has_free_slot(&self) -> bool {
        false
    }
    /// `true`: the card is taken as in conflict, so nothing is offered.
    fn probe_conflict(&self, _card: &Value) -> bool {
        true
    }
    fn order_for_sweep(&self, rows: Vec<Value>) -> Vec<Value> {
        rows
    }
    fn ask_ci_to_run_again(&self, _card: &Value) {
        said(NOT_CI_PHASE);
    }
    fn ci_verdict_missing(&self, card: &Value) -> bool {
        let rows: Option<Vec<board_contract::CheckRun>> = card.get("checks").and_then(|c| serde_json::from_value(c.clone()).ok());
        // Rows that cannot be read on an `unknown` bar count as a silent CI.
        if rows.is_none() && card.get("checks").is_some_and(|c| !c.is_null()) {
            return card["checksState"] == "unknown";
        }
        board_contract::ci_verdict_missing(card["checksState"].as_str(), rows.as_deref())
    }
    fn is_agent_working(&self, dispatch_state: Option<&str>) -> bool {
        board_base::is_agent_working(dispatch_state)
    }
    fn memory_brake_holds(&self) -> bool {
        true
    }
    fn note_stale_checks(&self, _task_id: &str, _checks_commit: Option<&str>, _delivery_commit: &str) {
        said(NOT_CHECKS);
    }
    fn open_question(&self, _human_ask: Option<&str>, _last_agent: Option<&str>) -> Option<String> {
        None
    }
    fn ask_is_agents_own(&self, _human_ask: Option<&str>, _by: Option<&str>) -> bool {
        false
    }
    fn classify_ask(&self, _question: &str, _class: Option<&str>) -> String {
        "person".into()
    }
    fn technical_ask_note(&self, question: &str) -> String {
        question.to_string()
    }
}

/// Only the sweep and the scheduled review read these: the answer that keeps a
/// card with a person.
impl ThreadRules for Host {
    fn ask_needs_person(&self, _text: &str, _class: Option<&str>) -> bool {
        true
    }
    fn agent_asks(&self, _thread: &[ThreadComment]) -> bool {
        true
    }
    fn held_by_bounce_cap(&self, _description: Option<&str>) -> bool {
        true
    }
    fn closes_alone(&self, _labels: &[String], _checks_state: Option<&str>) -> bool {
        false
    }
    fn is_ci_evidence(&self, cmd: &str) -> bool {
        board_contract::is_ci_evidence_check(cmd)
    }
    fn is_thread_speech(&self, comment: &ThreadComment) -> bool {
        !matches!(comment.kind.as_deref(), Some("service" | "status" | "review-note"))
    }
    fn is_person_speech(&self, comment: &ThreadComment) -> bool {
        comment_author::comment_author_label(comment.author.as_deref()).kind == "user"
    }
    fn author_kind(&self, author: Option<&str>) -> String {
        comment_author::comment_author_label(author).kind.to_string()
    }
}

impl FlowScheduled for Host {
    fn due(&self, _card: &ScheduledCard, _now_ms: i64, _minutes: i64, _immediate: bool, _no_delivery: bool) -> bool {
        false
    }
    fn review(&self, _card: &ScheduledCard, _doors: &dyn ScheduledDoors) -> Result<String, String> {
        Err(not_wired(NOT_SCHEDULED))
    }
    fn in_ci_phase(&self, card: &Value) -> bool {
        card["stage"] == "ci"
    }
    fn inspect(&self, _repo: &str, _task_id: &str, _commit: &str, _files: &[String]) -> Result<Value, String> {
        Err(not_wired(NOT_SCHEDULED))
    }
    fn false_main_claims(&self, _repo: &str, _thread: &[Value]) -> Result<Option<Vec<String>>, String> {
        Err(not_wired(NOT_SCHEDULED))
    }
    fn on_main(&self, _repo: &str, _commit: &str) -> Result<Option<bool>, String> {
        Err(not_wired(NOT_SCHEDULED))
    }
    fn delivery_diff(&self, _repo: &str, _commit: &str) -> Option<String> {
        None
    }
    fn split_diff(&self, _diff: &str) -> Option<Vec<String>> {
        None
    }
    fn diff_is_clipped(&self, _diff: &str) -> bool {
        true
    }
    fn run_sense(&self, _ask: &SenseAsk<'_>) -> Result<Value, String> {
        Err(not_wired(NOT_SCHEDULED))
    }
    fn thread_lines(&self, thread: &[Value]) -> Value {
        Value::Array(thread.to_vec())
    }
    fn thread_as_text(&self, thread: &[Value]) -> String {
        thread.iter().filter_map(|c| c["content"].as_str()).collect::<Vec<_>>().join("\n\n")
    }
}

/// No checks round starts from the flow: the desk refuses `run_checks_gate`.
impl FlowGate for Host {
    fn forget(&self, _task_id: &str) {}
    fn is_running(&self, _task_id: &str) -> bool {
        false
    }
    fn has_verdict_for(&self, _task_id: &str, _commit: Option<&str>) -> bool {
        false
    }
    fn leg(&self, _task_id: &str, _commit: Option<&str>, _leg_ms: u64, _run: GateRun) -> ChecksLeg {
        said(NOT_CHECKS);
        ChecksLeg::Interrupted(None)
    }
    fn running_count(&self) -> usize {
        0
    }
    fn cancel(&self, _task_id: &str) -> bool {
        false
    }
}

/// Unreachable for the same reason: every row is "not measured", never a green.
impl FlowChecks for Host {
    fn stopping(&self) -> bool {
        true
    }
    fn own_checks(&self, _cwd: &str) -> Vec<ReviewCheck> {
        Vec::new()
    }
    fn has_touched_tests(&self, _cwd: &str) -> bool {
        false
    }
    fn is_mac_only_diff(&self, _cwd: &str) -> bool {
        true
    }
    fn run(&self, _batch: &LocalRun<'_>, _lane: &dyn Lane, _progress: &mut dyn FnMut(usize)) -> Result<Vec<CheckRun>, Interrupt> {
        said(NOT_CHECKS);
        Err(Interrupt::Shutdown)
    }
    fn swap_interrupted(&self, _task_id: &str, _commit: Option<&str>) -> bool {
        false
    }
    fn interruption_count(&self, _task_id: &str, _commit: Option<&str>) -> usize {
        0
    }
    fn forget_delivery(&self, _task_id: &str) {}
    fn verdict_of(&self, _runs: &[CheckRun], _expected: usize) -> String {
        "unknown".into()
    }
    fn queue_skips_realign(&self, _mode: QueueMode) -> bool {
        false
    }
    fn delegated_to_queue(&self, _runs: &[CheckRun], _expected: usize, _mode: QueueMode) -> bool {
        false
    }
    fn format_comment(&self, _runs: &[CheckRun], _commit: Option<&str>) -> String {
        not_wired(NOT_CHECKS)
    }
    fn format_thread_summary(&self, _runs: &[CheckRun], _commit: Option<&str>) -> String {
        not_wired(NOT_CHECKS)
    }
    fn format_wait(&self, _progress: Option<&Progress>, _total: usize, _checks: &[ReviewCheck], _elapsed_ms: i64) -> String {
        not_wired(NOT_CHECKS)
    }
    fn supersede_earlier_rounds(&self, _cwd: &str, _task_id: &str) {}
    fn ci_not_measured(&self, check: &ReviewCheck, reason: &str, transient: bool) -> CheckRun {
        CheckRun { name: check.name.clone(), cmd: check.cmd.clone(), ok: false, not_measured: true, transient, tail: reason.into(), ..Default::default() }
    }
    fn ci_remeasurable(&self, _rows: &[CheckRun]) -> bool {
        false
    }
    fn ci_row_of_this_head(&self, _row: CheckRun, check: &ReviewCheck, _commit: &str) -> CheckRun {
        self.ci_not_measured(check, &not_wired(NOT_CHECKS), false)
    }
    fn ci_evidence(&self, _ask: &CiAsk<'_>, _lane: &dyn Lane, _on_wait: &mut dyn FnMut(CiLinks)) -> Option<Result<Vec<CheckRun>, CiFailure>> {
        None
    }
    fn attach_card_evidence(&self, _task_id: &str, _sha: &str, _cwd: &str) {}
    fn gate_free_delivery(&self, _task_id: &str, _project_id: &str, _cwd: &str, _runs: &mut Vec<CheckRun>) -> Option<bool> {
        Some(false)
    }
}

impl FlowRouter for Host {
    fn patch(&self, _pathname: &str, _body: &Value, _headers: &[(&str, String)]) -> Result<Option<u16>, String> {
        Err(not_wired("server-landing::LandingDesk::settle_delivery"))
    }
    fn session_token(&self, _session: &str) -> String {
        String::new()
    }
}
