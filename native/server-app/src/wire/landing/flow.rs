//! `server-landing::flow::Flow` over this server: the ports of the land of a card.
//!
//! The land a person asks for, the automatic one with its sweep of the review
//! cards, and the delivery rounds (`checks.rs` has the gate and the runner). What
//! the scheduled review asks is not wired: those ports say so or give the answer
//! that leaves the card and its work where they are. A card whose turn may be
//! live is never merged, and no worktree or branch is ever reaped.

use std::path::Path;
use std::sync::{Arc, Weak};
use std::time::Duration;

use axum::body::Body;
use axum::http::Request;
use tower::ServiceExt;

use serde_json::{json, Value};
use topics_server_core::js;
use topics_server_core::{Caller, Role};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_core::step_owners;
use topics_server_dispatcher::api::{Dispatch, Resume};
use topics_server_dispatcher::engine::Handle;
use topics_server_landing::api::{Flow, FlowOptions, FlowPorts, LandingState, LandingTicket};
use topics_server_landing::auto_merge::{RealignOutcome, TaskAutoMerge};
use topics_server_landing::github::same_red_redelivery::CommitFiles;
use topics_server_landing::history::landing_files::referenced_by_the_judge;
use topics_server_landing::history::Git;
use topics_server_landing::ports::flow::*;
use topics_server_landing::ports::{Card, QueueMode, ThreadComment, ThreadRules};
use topics_server_landing::records::queue::LandingQueue;
use topics_server_review::api::checks as checks_api;
use topics_server_review::api::ci as ci_api;
use topics_server_review::ports::checks as cp;
use topics_server_review::ports::ci;
use topics_server_review::checks::api::is_held_by_bounce_cap;
use topics_server_review::api::evidence as evidence_api;
use topics_server_shared::server::quiet_mode::is_quiet_mode;
use topics_server_shared::shared::workflow;
use topics_server_tasks::ports::QueryPorts;
use topics_server_tasks::pure::{board_base, board_contract, comment_author, task_labels::who_closes};
use topics_server_tasks::{AddCommentArgs, ListTasksInput, ReviewDecisionArgs, TaskService, UpdateArgs};
use topics_server_worktrees::api as trees;

use super::super::review::{git_ports, hostname, on_board, Previews, ReviewHost, ReviewSweep};
use super::super::shared::SharedPorts;
use super::super::tasks::Board;
use super::{live, records, LandingDesk};
use crate::App;

const NOT_DISPATCHER: &str = "server-dispatcher::TaskDispatcher (none in the registry)";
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
    pub(super) runtime: tokio::runtime::Handle,
    merger: Arc<TaskAutoMerge>,
}

impl Host {
    pub(super) fn app(&self) -> Result<Arc<App>, String> {
        self.app.upgrade().ok_or_else(|| "the server is closing".to_string())
    }

    pub(super) fn find<T: std::any::Any + Send + Sync>(&self) -> Option<Arc<T>> {
        self.app.upgrade()?.services.find::<T>()
    }

    fn board(&self) -> Result<Arc<Board>, String> {
        self.find::<Board>().ok_or_else(|| not_wired("server-tasks (no board)"))
    }

    pub(super) fn desk(&self) -> Result<Arc<LandingDesk>, String> {
        self.find::<LandingDesk>().ok_or_else(|| not_wired("server-landing::LandingDesk"))
    }

    fn entered<T>(&self, work: impl FnOnce() -> T) -> T {
        let _inside = self.runtime.enter();
        work()
    }

    pub(super) fn wait<T: Send>(&self, work: impl std::future::Future<Output = T> + Send) -> Result<T, String> {
        std::thread::scope(|scope| scope.spawn(|| self.runtime.block_on(work)).join()).map_err(|_| "the work stopped".to_string())
    }

    pub(super) fn change<T: Send + 'static>(&self, change: impl FnOnce(&TaskService) -> topics_server_tasks::Result<T> + Send + 'static) -> Result<T, String> {
        let board = self.board()?;
        self.entered(|| on_board(board, change))
    }

    fn sql(&self, query: &'static str, values: Vec<Option<String>>) -> Result<(), String> {
        self.change(move |svc| Ok(svc.db.execute(query, rusqlite::params_from_iter(values)).map(drop)?))
    }

    pub(super) fn read<T>(&self, query: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, String> {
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

    /// Is a turn of the chat this card is assigned to open. `true` when unreadable.
    pub(super) fn assigned_session_is_live(&self, task_id: &str) -> bool {
        let topic = self.read(|db| db.query_row("SELECT assigned_topic_id FROM tasks WHERE id = ?", [task_id], |r| r.get::<_, Option<String>>(0)).optional());
        match topic.map(Option::flatten) {
            Ok(Some(topic)) if !topic.is_empty() => self.app().map_or(true, |app| live::session_is_live(&app, &format!("topic:{}", topic.chars().take(8).collect::<String>()))),
            Ok(_) => false,
            Err(_) => true,
        }
    }

    /// The dispatcher that can put a card's agent back to work. A quiet copy has
    /// one that works no card.
    fn dispatcher(&self) -> Option<Arc<Handle>> {
        self.find::<Handle>().filter(|_| !is_quiet_mode(&topics_server_shared::api::process_env()))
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
        dispatcher: Some(shared.clone()),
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

impl Host {
    fn is_sweepable(&self, card: &Value) -> bool {
        let Some(id) = card["id"].as_str() else { return false };
        self.read(|db| Ok(step_owners::is_held(db, id).ok())).ok().flatten() == Some(false)
    }
}

pub(super) fn host(app: Weak<App>, runtime: tokio::runtime::Handle, merger: Arc<TaskAutoMerge>) -> Host {
    Host { app, runtime, merger }
}

/// The dispatcher of the registry, looked up when asked.
impl FlowDispatcher for Host {
    fn resume(&self, task_id: &str, message: &str) -> Result<(), String> {
        let handle = self.dispatcher().ok_or_else(|| not_wired(NOT_DISPATCHER))?;
        // Posted here, not awaited: the turn is the dispatcher's.
        drop(self.entered(|| Dispatch::resume(&*handle, task_id, message, Resume::default())));
        Ok(())
    }
    fn on_enter_todo(&self, project_id: &str, task_id: &str) {
        if let Some(handle) = self.dispatcher() {
            handle.on_enter_todo(project_id, task_id);
        }
    }
    fn on_leave_todo(&self, task_id: &str) {
        if let Some(handle) = self.dispatcher() {
            handle.on_leave_todo(task_id);
        }
    }
    fn on_blocker_done(&self, task_id: &str) {
        if let Some(handle) = self.dispatcher() {
            handle.on_blocker_done(task_id);
        }
    }
}

impl FlowStore for Host {
    /// A reader: the land path only reads. The tables the flow writes (pending
    /// deliveries, scheduled review) belong to paths the desk refuses.
    fn with(&self, work: &mut dyn FnMut(&Connection)) {
        let done = self.read(|db| {
            work(db);
            Ok(())
        });
        if let Err(error) = done {
            eprintln!("[landing] database: {error}");
        }
    }
}

impl FlowCards for Host {
    fn get(&self, task_id: &str, project_id: Option<&str>) -> Option<CardBundle> {
        let board = self.board().map_err(|e| eprintln!("[landing] {e}")).ok()?;
        let found = board.read(|svc| svc.get(task_id, project_id)).map_err(|e| eprintln!("[landing] card {task_id}: {e}")).ok()??;
        reshape!(found).map_err(|e| eprintln!("[landing] card {task_id}: {e}")).ok()
    }
    /// A card in review goes back to its agent only when one can be resumed: else
    /// it would sit in progress with nobody on it, and the land says why instead.
    fn retract(&self, change: &Retraction<'_>) -> Result<Value, String> {
        if change.status == "in_progress" && self.dispatcher().is_none() && FlowCards::get(self, change.task_id, None).is_none_or(|b| b.task["status"] == "review") {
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
    /// The review cards the sweep looks at. Left out, so that nothing moves them:
    /// those a person took. What cannot land here is refused at the land itself.
    fn list_review(&self) -> Vec<Value> {
        let listed = self.board().and_then(|board| {
            let input = ListTasksInput { scope: "all".into(), status: Some("review".into()), roots_only: Some(true), ..Default::default() };
            board.read(|svc| svc.list(&input)).map_err(|e| e.to_string())
        });
        let cards = listed.map_err(|e| eprintln!("[auto-land] review cards unreadable: {e}")).unwrap_or_default();
        cards.iter().filter_map(|card| serde_json::to_value(card).ok()).filter(|card| self.is_sweepable(card)).collect()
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
    fn has_live_turn(&self, session_key: &str) -> bool {
        self.app().map_or(true, |app| live::session_is_live(&app, session_key))
    }
    fn land_refusal(&self, task_id: &str) -> Option<String> {
        match self.desk() {
            Ok(desk) => desk.auto_land_refusal(task_id),
            Err(error) => Some(error),
        }
    }
    fn delivery_referenced(&self, task_id: &str, commit: &str, files: &[String]) -> Option<Result<Option<Vec<String>>, String>> {
        let desk = self.desk().ok()?;
        let Some(found) = desk.delivery_ref(task_id) else { return Some(Ok(None)) };
        Some(Ok(referenced_by_the_judge(Git::query(desk.runner().as_ref()), &found.repo_path, commit, files)))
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
    fn capture_delivery(&self, task_id: &str) -> Result<(), String> {
        self.entered(|| self.desk()?.capture_delivery(task_id))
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
    fn live_turns(&self, inside_land: bool) -> Option<Result<u64, String>> {
        Some(self.app().and_then(|app| live::open_turns(&app, inside_land)))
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
    /// The checks measure the tree that lands. Asked while the card's own turn
    /// waits on the delivery, so the refusals of a land do not apply.
    fn realign_for_checks(&self, task_id: &str) -> Option<Result<RealignOutcome, String>> {
        Some(self.merger.realign(task_id).map_err(|t| t.0))
    }
    fn commits_since(&self, cwd: &str, since: &str) -> Option<Vec<CommitFiles>> {
        let db = self.app().ok()?.ctx.db.clone();
        let found = topics_server_tasks_api::own_commits_since(&git_ports(db), cwd, since).ok()??;
        Some(found.into_iter().map(|c| CommitFiles { files: c.files }).collect())
    }
    fn sees_checkouts(&self) -> bool {
        true
    }
    /// The card's branch worktree and its HEAD; `None` for a card with none here.
    fn task_checkout(&self, task_id: &str) -> Option<Result<Option<CheckoutRef>, String>> {
        let desk = match self.desk() {
            Ok(desk) => desk,
            Err(error) => return Some(Err(error)),
        };
        Some(desk.checkout_of(task_id))
    }
}

/// The CI phase takes the red cards back to their agents. It enters no card: its
/// land is the pull request one, which is not wired, so a board with a phase is
/// refused at the desk.
impl FlowCiPhase for Host {
    fn land_then_measure(&self, _project_id: &str, _task_id: &str) -> Option<LandingTicket> {
        None
    }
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
    /// An error would stop the sweep for every card behind this one: the red
    /// card stays in review instead.
    fn bounce_red(&self, project_id: &str, task_id: &str) -> Result<bool, String> {
        let Some(phase) = self.find::<ci_api::CiPhase>() else { return Ok(false) };
        if self.dispatcher().is_none() {
            return Ok(false);
        }
        let (project, task) = (project_id.to_string(), task_id.to_string());
        Ok(self.wait(async move { phase.bounce_red(&project, &task).await }).and_then(|moved| moved).unwrap_or_else(|error| {
            eprintln!("[auto-land] {task_id}: red not sent back: {error}");
            false
        }))
    }
    /// A board with no phase: the phase closes what already landed and offers the
    /// rest to the automatic land. A board with one is offered to it alone.
    fn after_delivery(&self, project_id: &str, task_id: &str) -> Result<(), String> {
        if self.ci_mode(project_id)? != "off" {
            return self.desk()?.try_auto_land(project_id, task_id);
        }
        let phase = self.find::<ci_api::CiPhase>().ok_or_else(|| not_wired(NOT_CI_PHASE))?;
        let (project, task) = (project_id.to_string(), task_id.to_string());
        self.wait(async move { phase.after_delivery(&project, &task).await })?
    }
    fn landed_on_main(&self, card: &Card) -> bool {
        if card.0["landingState"] != "landed" {
            return false;
        }
        let Some(id) = card.0["id"].as_str() else { return false };
        self.read(|db| db.query_row("SELECT landing_witnessed FROM tasks WHERE id = ?", [id], |r| r.get::<_, Option<i64>>(0)).optional())
            .is_ok_and(|w| w.flatten() == Some(1))
    }
    fn bounce_with_reason(&self, project_id: &str, task_id: &str, reason: &str, as_what: &str) -> bool {
        let Some(phase) = self.find::<ci_api::CiPhase>() else { return false };
        if self.dispatcher().is_none() {
            return false;
        }
        let how = match as_what {
            "answer" => ci_api::BounceAs::Answer,
            "scheduled" => ci_api::BounceAs::Scheduled,
            "no-outcome" => ci_api::BounceAs::NoOutcome,
            _ => ci_api::BounceAs::Red,
        };
        let (project, task, reason) = (project_id.to_string(), task_id.to_string(), reason.to_string());
        self.wait(async move { phase.bounce_with_reason(&project, &task, &reason, how).await }).unwrap_or(false)
    }
    /// The phase's queue lives in memory and this server enters no card in it.
    fn return_to_ci_phase(&self, _project_id: &str, _task_id: &str) {}
    fn red_comment_of(&self, task_id: &str) -> Result<Option<String>, String> {
        let phase = self.find::<ci_api::CiPhase>().ok_or_else(|| not_wired(NOT_CI_PHASE))?;
        let task = task_id.to_string();
        self.wait(async move { phase.red_comment_of(&task).await })
    }
    /// The CI of main has its own watch, armed by the review wiring.
    fn sweep_after_land(&self) {}
}

impl FlowReview for Host {
    fn plan_land_conflict(&self, project_id: &str, task_id: &str, files: &[String], commit: Option<&str>) -> LandConflict {
        Host::plan_land_conflict(self, project_id, task_id, files, commit)
    }
    fn answer_land_conflict(&self, task_id: &str, taken: bool) {
        Host::answer_land_conflict(self, task_id, taken);
    }
    fn settle_conflict(&self, project_id: &str, task_id: &str) -> bool {
        Host::settle_conflict(self, project_id, task_id)
    }
    /// Without a sweep nothing can be measured again, so no card waits for it.
    fn unmeasured_in_review(&self, card: &Value) -> bool {
        self.find::<ReviewSweep>().is_some() && sweep_task(card).is_some_and(|t| checks_api::unmeasured_in_review(&t))
    }
    fn remeasure_in_review(&self, card: &Value) {
        let (Some(sweep), Some(task)) = (self.find::<ReviewSweep>(), sweep_task(card)) else { return };
        // The slot is taken here; the measure runs on its own.
        let measured = self.entered(|| sweep.remeasure_in_review(task));
        let id = card["id"].as_str().unwrap_or_default().to_string();
        self.runtime.spawn(async move {
            if let Err(error) = measured.await {
                eprintln!("[review-sweep] {id}: misura fallita: {error}"); // allow-italian: the line Bun logs
            }
        });
    }
    fn is_measuring(&self, task_id: &str) -> bool {
        self.find::<ReviewSweep>().is_some_and(|sweep| sweep.is_measuring(task_id))
    }
    fn has_free_slot(&self) -> bool {
        self.find::<ReviewSweep>().is_some_and(|sweep| sweep.has_free_slot())
    }
    /// A green card whose pull request conflicts with main goes back to its
    /// agent. `true` when it could not be asked: nothing is offered on a guess.
    fn probe_conflict(&self, card: &Value) -> bool {
        let (Some(sweep), Some(task)) = (self.find::<ReviewSweep>(), sweep_task(card)) else { return true };
        let asked = self.wait(async move { sweep.probe_conflict(&task).await });
        asked.and_then(|moved| moved).unwrap_or_else(|error| {
            eprintln!("[review-sweep] conflict probe: {error}");
            true
        })
    }
    fn order_for_sweep(&self, rows: Vec<Value>) -> Vec<Value> {
        let mut tasks: Vec<_> = rows.iter().enumerate().filter_map(|(i, row)| Some((i, sweep_task(row)?))).collect();
        tasks.sort_by(|a, b| a.1.created_at.cmp(&b.1.created_at));
        // First the cards a person already said to land, which only wait for the bar.
        tasks.sort_by_key(|(_, t)| !(t.land_intent.as_deref() == Some("human") && checks_api::unmeasured_in_review(t)));
        let mut rows: Vec<Option<Value>> = rows.into_iter().map(Some).collect();
        tasks.into_iter().filter_map(|(i, _)| rows.get_mut(i)?.take()).collect()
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
    fn note_stale_checks(&self, task_id: &str, checks_commit: Option<&str>, delivery_commit: &str) {
        let Some(review) = self.find::<ReviewHost>() else { return };
        if let Err(error) = self.wait(ci::Rounds::note_stale_checks(&*review, task_id, checks_commit, delivery_commit)) {
            eprintln!("[landing] stale checks note of {task_id}: {error}");
        }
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

/// What the automatic land and its sweep read off a card and its thread.
impl ThreadRules for Host {
    fn ask_needs_person(&self, text: &str, class: Option<&str>) -> bool {
        workflow::ask_needs_person(&SharedPorts, text, class)
    }
    /// Unreadable counts as a question.
    fn agent_asks(&self, thread: &[ThreadComment]) -> bool {
        let comments: Vec<Value> = thread.iter().map(|c| json!({ "author": c.author, "kind": c.kind, "content": c.content })).collect();
        self.board().map_or(true, |board| board.agent_ask_in_thread(&Value::Array(comments)).is_some())
    }
    fn held_by_bounce_cap(&self, description: Option<&str>) -> bool {
        is_held_by_bounce_cap(description)
    }
    fn closes_alone(&self, labels: &[String], checks_state: Option<&str>) -> bool {
        who_closes(labels, checks_state) == "conductor"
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

/// The remembered delivery, back through the server's own front door.
impl FlowRouter for Host {
    fn patch(&self, pathname: &str, body: &Value, headers: &[(&str, String)]) -> Result<Option<u16>, String> {
        let app = self.app()?;
        let mut request = Request::builder().method("PATCH").uri(pathname);
        for (name, value) in headers {
            request = request.header(*name, value);
        }
        let mut request = request.body(Body::from(body.to_string())).map_err(|e| e.to_string())?;
        // What the server asks of itself: the owner, on this machine.
        request.extensions_mut().insert(Caller { role: Some(Role::Owner), address: std::net::Ipv4Addr::LOCALHOST.into(), via_tunnel: false, ..Caller::unknown() });
        let routes = app.router().with_state(app.ctx.clone());
        let answer = self.wait(async move { routes.oneshot(request).await })?.unwrap_or_else(|never| match never {});
        Ok(Some(answer.status().as_u16()))
    }
    fn session_token(&self, session: &str) -> String {
        topics_server_metering::machine::session_token::mint_session_token(&topics_server_core::dirs::topics_home(), session).unwrap_or_else(|error| {
            eprintln!("[checks] session token of {session}: {error}");
            String::new()
        })
    }
}

/// A card row as the review sweep of `server-review` reads it.
fn sweep_task(card: &Value) -> Option<cp::SweepTask> {
    let text = |field: &str| card[field].as_str().map(str::to_string);
    Some(cp::SweepTask {
        id: text("id")?,
        project_id: text("projectId")?,
        delivery_commit: text("deliveryCommit"),
        delivery_branch: text("deliveryBranch"),
        human_ask: text("humanAsk"),
        checks_state: text("checksState"),
        checks_commit: text("checksCommit"),
        created_at: text("createdAt").unwrap_or_default(),
        land_intent: text("landIntent"),
    })
}
