//! `FlowHost` and `FlowRouter`: the options `boot/tasks-router.ts` gives the
//! router. What no crate can do yet answers `not wired: ...`; nothing here
//! removes or publishes without the guards of Bun.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_agents_around::api::{push_main_to_origin, MainPush};
use topics_server_agents_around::ports::{GitOutput, MainPushRepo, QueueMode as PushQueue};
use topics_server_core::dirs;
use topics_server_core::rusqlite::{self, OptionalExtension};
use topics_server_landing::api::{checks_lanes, FlowOptions};
use topics_server_landing::github::node_delivery_meter::NodeDeliveryCheckout;
use topics_server_landing::github::same_red_redelivery::CommitFiles;
use topics_server_landing::history::delivery_branch_ref::{DeliveryBranchDeps, WorktreeMode};
use topics_server_landing::history::landing_files::{landing_files, referenced_by_the_judge};
use topics_server_landing::history::Git;
use topics_server_landing::ports::flow::{CardBundle, CheckoutRef, FlowHost, FlowRouter, Job, Merger, Release};
use topics_server_landing::ports::*;
use topics_server_review::api::ci::{self, Gh, RealMainCi, Spawn, Spawned};
use topics_server_review::api::evidence as sight;
use topics_server_tasks::AddCommentArgs;
use topics_server_tasks_api::{Forward, PortError, Ports, Request, Sweep, TasksApi};
use topics_server_worktrees::api as worktrees;

use super::super::chat::Headless;
use super::super::review::{on_board, ReviewHost};
use super::super::tasks::Board;
use super::{audit, BoundedRunner, LandingDesk, LandingHost};

const KILL_GRACE: Duration = Duration::from_secs(5);

pub(super) struct HostPorts {
    host: LandingHost,
}

pub(super) fn options() -> FlowOptions {
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
    FlowOptions { checks_lanes: checks_lanes(std::env::var("TOPICS_CHECKS_LANES").ok().as_deref(), cores), ..FlowOptions::default() }
}

/// Stopping a live turn gives no error back: without it a land does not start.
pub(super) fn missing(host: &LandingHost) -> Option<String> {
    host.find::<Headless>("server-chat::abort_headless_turn").err().map(|_| "server-chat::abort_headless_turn".into())
}

/// `gh` and git of `server-review`, on the landing's bounded runner.
struct RunnerSpawn(Arc<BoundedRunner>);

impl Spawn for RunnerSpawn {
    fn run<'a, 'b, 'c, 'future>(
        &'a self,
        words: &'b [String],
        cwd: &'c str,
        cap_ms: u64,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Spawned> + Send + 'future>>
    where
        'a: 'future,
        'b: 'future,
        'c: 'future,
        Self: 'future,
    {
        let (runner, words, cwd) = (self.0.clone(), words.to_vec(), cwd.to_string());
        Box::pin(async move {
            let ran = tokio::task::spawn_blocking(move || {
                let words: Vec<&str> = words.iter().map(String::as_str).collect();
                runner.run(&Command { argv: &words, cwd: Some(&cwd), timeout: Duration::from_millis(cap_ms), ..Default::default() })
            });
            match ran.await {
                Ok(out) => Spawned { code: i64::from(out.code), out: out.stdout, err: out.stderr },
                Err(e) => Spawned { code: 1, out: String::new(), err: e.to_string() },
            }
        })
    }
}

/// What `push_main_to_origin` asks about a checkout.
pub(super) struct PushRepo<'a>(pub &'a LandingHost);

impl MainPushRepo for PushRepo<'_> {
    fn git(&self, cwd: &str, args: &[&str]) -> Result<GitOutput, String> {
        let mut words = vec!["git", "-C", cwd];
        words.extend_from_slice(args);
        let timeout = if args.first() == Some(&"push") { timeouts::WRITE } else { timeouts::QUERY };
        let out = self.0.runner.run(&Command { argv: &words, env: &[("GIT_TERMINAL_PROMPT", "0")], timeout, ..Default::default() });
        Ok(GitOutput { code: out.code, stdout: out.stdout, stderr: out.stderr })
    }
    fn integration_branch(&self, repo: &str) -> Result<String, String> {
        Ok(worktrees::integration_branch(Path::new(repo)))
    }
    fn publish_main_disabled(&self, repo: &str) -> Result<bool, String> {
        worktrees::publish_main_disabled(Path::new(repo))
    }
    /// No GitHub origin is no queue; a queue nobody can read is "unknown", so no push.
    fn queue_mode(&self, repo: &str) -> Result<PushQueue, String> {
        let desk = self.0.find::<LandingDesk>("server-landing::LandingDesk")?;
        Ok(match self.0.repo(repo).map_err(|t| t.0)? {
            Err(_) => PushQueue::Off,
            Ok(name) => match desk.merge_queue.fresh_mode(repo, &name) {
                QueueMode::On => PushQueue::On,
                QueueMode::Off => PushQueue::Off,
                QueueMode::Unknown => PushQueue::Unknown,
            },
        })
    }
}

impl HostPorts {
    pub(super) fn new(host: LandingHost) -> Self {
        Self { host }
    }

    fn board(&self) -> Result<Arc<Board>, String> {
        self.host.find::<Board>("server-tasks::TaskService (no board)")
    }

    fn desk(&self) -> Result<Arc<LandingDesk>, String> {
        self.host.find::<LandingDesk>("server-landing::LandingDesk")
    }

    fn review(&self) -> Result<Arc<ReviewHost>, String> {
        self.host.find::<ReviewHost>("server-review::ReviewHost")
    }

    fn repo_of(&self, task_id: &str) -> Option<String> {
        self.desk().ok()?.delivery_ref(task_id).map(|found| found.repo_path)
    }

    fn git(&self, cwd: &str, args: &[&str]) -> Output {
        Git::query(self.host.runner.as_ref()).run(cwd, args)
    }

    fn record_state(&self, task_id: &str, state: &str, witnessed: bool) -> Result<(), String> {
        let (board, id, state) = (self.board()?, task_id.to_string(), state.to_string());
        self.host.within(|| on_board(board, move |svc| svc.record_landing_state(&id, &state, &svc.ports.now(), witnessed)))
    }

    /// The board and git, as `tasks-reap.ts` asks them.
    fn reap_port(&self, name: &str, args: &[Value]) -> Result<Value, PortError> {
        let text = |i: usize| args.get(i).and_then(Value::as_str).unwrap_or("").to_string();
        let value = args.first().cloned().unwrap_or(Value::Null);
        let failed = |e: String| PortError::new(e);
        match name {
            "host_has" => Ok(json!(matches!(value.as_str(), Some("deleteTaskWorktree" | "taskWorktreeDirtProbe" | "taskBranchStatus")))),
            "task_worktree_dirt_probe" => Ok(self.dirt_probe(&text(0))),
            "task_branch_status" => self.branch_status(&text(0)).map_err(failed),
            "decide_post_land_reap" => {
                let input: worktrees::PostLandInput = serde_json::from_value(value).map_err(|e| PortError::new(e.to_string()))?;
                Ok(serde_json::to_value(worktrees::decide_post_land_reap(&input)).map_err(|e| PortError::new(e.to_string()))?)
            }
            "delete_task_worktree" => self.delete_worktree(&text(0)).map_err(failed),
            "svc_add_comment" => {
                let word = |k: &str| value[k].as_str().map(str::to_string);
                let note = AddCommentArgs {
                    task_id: word("taskId").unwrap_or_default(),
                    author: "system".into(),
                    kind: word("kind"),
                    content: word("content").unwrap_or_default(),
                    ..Default::default()
                };
                let board = self.board().map_err(failed)?;
                self.host.within(|| on_board(board, move |svc| svc.add_comment(&note).map(drop))).map_err(failed)?;
                Ok(Value::Null)
            }
            "svc_get" => {
                let (id, project) = (text(0), args.get(1).and_then(Value::as_str).map(str::to_string));
                let board = self.board().map_err(failed)?;
                let found = board.read(move |svc| svc.get(&id, project.as_deref())).map_err(|e| PortError::new(e.to_string()))?;
                Ok(found.map_or(Value::Null, |f| json!({ "task": f.task })))
            }
            "attempts_list" => {
                let id = text(0);
                let branches = self
                    .host
                    .ctx
                    .db
                    .read_blocking(|db| {
                        let mut read = db.prepare("SELECT branch FROM task_attempts WHERE task_id = ?1 ORDER BY idx")?;
                        let rows = read.query_map([id], |r| r.get::<_, Option<String>>(0))?;
                        rows.collect::<rusqlite::Result<Vec<_>>>()
                    })
                    .map_err(|e| PortError::new(e.to_string()))?;
                Ok(Value::Array(branches.into_iter().map(|b| json!({ "branch": b })).collect()))
            }
            // The callers here always name the checkout.
            "list_project_dirs" => Ok(json!([])),
            "close_delivery" => {
                let word = |k: &str| value[k].as_str().unwrap_or("").to_string();
                let (cwd, branch, reason, close_pr) = (word("cwd"), word("branch"), word("reason"), value["closePr"] == json!(true));
                if cwd.is_empty() {
                    return Err(PortError::new("close_delivery: no checkout"));
                }
                let gh = Gh { spawn: Arc::new(RunnerSpawn(self.host.runner.clone())), home: cwd.clone() };
                let done = self.host.wait(async move { ci::close_ci_draft(&gh, &cwd, &branch, &reason, close_pr).await }).map_err(failed)?;
                serde_json::to_value(done).map_err(|e| PortError::new(e.to_string()))
            }
            "broadcast" => {
                self.host.ctx.events.publish(value);
                Ok(Value::Null)
            }
            other => Err(PortError::new(format!("not wired: server-tasks-api::Ports::{other}"))),
        }
    }

    fn ports(&self) -> impl Ports {
        let own = Self { host: self.host.clone() };
        Forward { call: move |name: &str, args: Vec<Value>| own.reap_port(name, &args), db: self.host.ctx.db.clone() }
    }

    fn branch_worktree(&self, task_id: &str) -> Option<topics_server_landing::history::delivery_branch_ref::DeliveryWorktree> {
        self.host.worktree_of_task(task_id).filter(|w| w.mode == WorktreeMode::Branch)
    }

    /// `worktreeDirtProbe`: `ok: false` is "git did not say", never "clean".
    fn dirt_probe(&self, task_id: &str) -> Value {
        let Some(found) = self.branch_worktree(task_id) else { return Value::Null };
        let status = self.git(&found.abs_path, &["status", "--porcelain"]);
        if status.code != 0 {
            return json!({ "ok": false, "paths": [] });
        }
        json!({ "ok": true, "paths": worktrees::real_dirt_paths(&status.stdout) })
    }

    fn branch_status(&self, task_id: &str) -> Result<Value, String> {
        let Some(found) = self.branch_worktree(task_id) else { return Ok(Value::Null) };
        let Some(branch) = found.branch_name.filter(|b| !b.is_empty()) else { return Ok(Value::Null) };
        let Some(repo) = self.host.store_repo_path(&found.project_id) else { return Ok(Value::Null) };
        let state = worktrees::branch_status_from_repo(Path::new(&repo), Some(&branch), "main")?;
        serde_json::to_value(state).map_err(|e| e.to_string())
    }

    /// Only the manager removes a worktree, with its default: uncommitted work and
    /// unmerged commits hold it.
    fn delete_worktree(&self, task_id: &str) -> Result<Value, String> {
        let Some(found) = self.host.worktree_of(task_id).map_err(|t| t.0)? else { return Ok(json!(false)) };
        let manager = self.host.find::<worktrees::Manager>("server-worktrees::Manager::delete");
        match manager {
            Ok(manager) => manager.delete(&found.id, worktrees::DeleteOptions::default()).map(|done| json!(done)).map_err(|e| format!("{e:?}")),
            Err(why) => {
                eprintln!("[land] worktree of {task_id} left where it is: {why}");
                Err(why)
            }
        }
    }

    fn delivery_repo_files(&self, task_id: &str, commit: &str) -> Option<Vec<String>> {
        let repo = self.repo_of(task_id)?;
        landing_files(Git::land(self.host.runner.as_ref()), &repo, commit, "main")
    }

    fn hold_card(&self, bundle: Option<&CardBundle>) -> Result<Option<sight::HoldCard>, String> {
        bundle.map(|b| serde_json::to_value(b).and_then(serde_json::from_value).map_err(|e| e.to_string())).transpose()
    }

    /// `delegateSightOk` of the board; no settings row is off.
    fn delegation_on(&self, project_id: &str) -> bool {
        let project = project_id.to_string();
        let Ok(board) = self.board() else { return false };
        board.read(move |svc| svc.get_board_settings(&project)).is_ok_and(|s| s["delegateSightOk"] == json!(true))
    }
}

impl FlowHost for HostPorts {
    fn auto_merge(&self) -> Option<Arc<dyn Merger>> {
        self.desk().ok().map(|desk| desk.auto_merge.clone() as Arc<dyn Merger>)
    }

    fn broadcast(&self, frame: Value) {
        self.host.ctx.events.publish(frame);
    }

    fn broadcast_topic(&self, _topic_id: &str, frame: Value) {
        self.host.ctx.events.publish(frame);
    }

    fn log(&self, line: &str) {
        eprintln!("{line}");
    }

    fn hostname(&self) -> String {
        super::super::review::hostname().unwrap_or_default()
    }

    fn spawn(&self, job: Job) {
        match &self.host.runtime {
            Some(runtime) => drop(runtime.spawn_blocking(job)),
            None => drop(std::thread::spawn(job)),
        }
    }

    fn after(&self, delay: Duration, job: Job) {
        match &self.host.runtime {
            Some(runtime) => drop(runtime.spawn(async move {
                tokio::time::sleep(delay).await;
                drop(tokio::task::spawn_blocking(job));
            })),
            None => drop(std::thread::spawn(move || {
                std::thread::sleep(delay);
                job();
            })),
        }
    }

    /// Without the registry an attempt row is believed, as in Bun.
    fn sees_streams(&self) -> bool {
        self.host.find::<topics_server_prompt::service::PromptService>("server-prompt::PromptService").is_ok()
    }

    fn has_live_turn(&self, session_key: &str) -> bool {
        self.host
            .find::<topics_server_prompt::service::PromptService>("server-prompt::PromptService")
            .is_ok_and(|p| p.streams().is_streaming(session_key).is_some())
    }

    /// `true`: a delivery nobody can check out is said on the card, not passed in silence.
    fn can_node_checkout(&self) -> bool {
        true
    }

    fn node_checkout(&self, _task_id: &str) -> Result<Option<Arc<dyn NodeDeliveryCheckout>>, String> {
        Err("not wired: server-worktrees::openNodeCheckWorktree (node-check-worktree.ts)".into())
    }

    fn integration_repo(&self, task_id: &str) -> Option<String> {
        self.repo_of(task_id)
    }

    fn capture_delivery(&self, _task_id: &str) -> Result<(), String> {
        Err("not wired: server-landing::capture_delivery (taskDeliveryRef)".into())
    }

    /// Returns after the signal is out: the tree is read before the turn is cut.
    fn kill_agent_tree(&self, session_key: &str) {
        let Some(pid) = topics_server_providers::core::procs::session_cli_pid(session_key) else { return };
        if let Err(error) = self.host.wait(topics_server_fleet::processes::tree::kill_process_tree(pid, KILL_GRACE, false)) {
            eprintln!("[land] agent tree of {session_key} not stopped: {error}");
        }
    }

    fn abort_turn(&self, session_key: &str, cause: &str) {
        let Ok(headless) = self.host.find::<Headless>("server-chat::abort_headless_turn") else {
            return eprintln!("[land] turn of {session_key} not stopped: not wired: server-chat::abort_headless_turn");
        };
        let (key, cause) = (session_key.to_string(), cause.to_string());
        // Its calls block: never on a runtime thread.
        std::thread::spawn(move || topics_server_chat::turn::headless_turns::abort_headless_turn(&*headless, &key, &cause));
    }

    fn stop_card_processes(&self, card_id: &str) -> Result<(), String> {
        let commands = self.host.find::<topics_server_fleet::api::commands::Commands>("server-fleet::Commands::stop_card_command_processes")?;
        self.host.within(|| drop(commands.stop_card_command_processes(card_id)));
        Ok(())
    }

    fn mark_land_pending(&self, task_id: &str) -> Result<(), String> {
        self.record_state(task_id, "unlanded", false)
    }

    fn teardown_preview(&self, task_id: &str) -> Result<(), String> {
        let previews = self.host.find::<super::super::review::Previews>("server-review::PreviewManager::teardown")?;
        let id = task_id.to_string();
        self.host.wait(async move { previews.teardown(&id).await })
    }

    fn reap_after_land(&self, task_id: &str, outcome: &str) -> Result<(), String> {
        // A worktree that stays is not a failed land: the push and the release still run.
        if let Err(error) = topics_server_tasks_api::reap_after_land(&self.ports(), task_id, outcome) {
            eprintln!("[land] reap of {task_id} failed, the worktree stays: {error}");
        }
        Ok(())
    }

    fn sweep_remote_delivery(&self, project_id: &str, task_id: &str, comment: &str, cwd: &str, landed: Option<&str>) -> Result<(), String> {
        let over = Sweep { cwd: Some(cwd.to_string()), landed: landed.map(str::to_string), ..Default::default() };
        topics_server_tasks_api::sweep_remote_delivery(&self.ports(), project_id, task_id, comment, over).map_err(|e| e.to_string())
    }

    fn stamp_landing(&self, task_id: &str, verdict: &str) -> Result<(), String> {
        if verdict == "ask" {
            return self.host.within(|| audit::audit_one(&self.host, task_id));
        }
        self.record_state(task_id, verdict, true)
    }

    fn confirm_landed_on_main(&self, repo: &str, commit: &str) -> Option<Result<Option<bool>, String>> {
        let main = worktrees::integration_branch(Path::new(repo));
        Some(Ok(worktrees::commit_is_ancestor(Path::new(repo), commit, &main)))
    }

    fn already_landed_proof(&self, repo: &str, task_id: &str, commit: &str) -> Option<Result<Option<String>, String>> {
        Some((|| {
            let at = Path::new(repo);
            let main = worktrees::published_main_ref(at)?;
            if worktrees::commit_is_ancestor(at, commit, &main) == Some(true) {
                return Ok(Some(commit.to_string()));
            }
            let board = self.board()?;
            let merge = topics_server_tasks::side::runs::diff_range::landed_merge_range(&*board, repo, task_id, Some(&main));
            let sha = merge.and_then(|m| m.range.split("..").nth(1).map(str::to_string)).filter(|s| !s.is_empty());
            Ok(sha.filter(|sha| worktrees::commit_is_ancestor(at, commit, sha) == Some(true)))
        })())
    }

    fn delivery_files(&self, task_id: &str, commit: &str) -> Option<Result<Option<Vec<String>>, String>> {
        Some(Ok(self.delivery_repo_files(task_id, commit)))
    }

    fn delivery_referenced(&self, task_id: &str, commit: &str, files: &[String]) -> Option<Result<Option<Vec<String>>, String>> {
        let found = self.repo_of(task_id).and_then(|repo| referenced_by_the_judge(Git::land(self.host.runner.as_ref()), &repo, commit, files));
        Some(Ok(found))
    }

    /// `Some(Err)` when nobody counts: `None` would read as "no need to wait".
    fn live_turns(&self, inside_land: bool) -> Option<Result<u64, String>> {
        Some((|| {
            let census = self.host.find::<topics_server_system_around::processes::census::Census>("server-system-around::Census")?;
            let working = census.0.still_working()?.working;
            let lands = self.desk()?.queue.in_flight().saturating_sub(usize::from(inside_land));
            Ok(u64::from(working) + lands as u64)
        })())
    }

    fn sees_checkouts(&self) -> bool {
        true
    }

    fn task_checkout(&self, task_id: &str) -> Option<Result<Option<CheckoutRef>, String>> {
        Some(Ok(self.branch_worktree(task_id).map(|w| {
            let commit = worktrees::resolve_commit(Path::new(&w.abs_path), "HEAD");
            CheckoutRef { cwd: w.abs_path, commit }
        })))
    }

    fn own_commit_files(&self, cwd: &str) -> Result<Option<usize>, String> {
        let head = self.git(cwd, &["rev-parse", "--abbrev-ref", "HEAD"]);
        let branch = head.stdout.trim();
        if head.code != 0 || branch.is_empty() || branch == "HEAD" {
            return Ok(None);
        }
        let Some(commits) = worktrees::list_own_commits(Path::new(cwd), branch, &worktrees::OwnCommitsOptions::default()) else { return Ok(None) };
        let mut files = HashSet::new();
        for sha in commits {
            let shown = self.git(cwd, &["show", "--name-status", "--format=", "--no-renames", &sha]);
            if shown.code != 0 {
                return Ok(None);
            }
            files.extend(shown.stdout.lines().filter_map(|l| l.split_once('\t')).map(|(_, path)| path.trim().to_string()).filter(|p| !p.is_empty()));
        }
        Ok(Some(files.len()))
    }

    /// `releaseToProduction` is off without a production checkout in the settings.
    fn release_after_land(&self, _repo: &str, commit: &str) {
        let set = self.host.ctx.db.read_blocking(|db| {
            db.query_row("SELECT production_checkout FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<String>>(0)).optional()
        });
        match set {
            Ok(found) if found.clone().flatten().is_none_or(|c| c.trim().is_empty()) => {}
            _ => eprintln!("[release] {commit}: production release not started: not wired: server-system-around::ReleaseHost"),
        }
    }

    fn release_main(&self, repo: &str, commit: Option<&str>) -> Result<Release, String> {
        use topics_server_system_around::integrations::release_deploy::{start_release_deploy, MainRelease};
        let release = self.host.find::<MainRelease>("server-system-around::MainRelease::request")?;
        let env = topics_server_shared::api::process_env().into_iter().collect();
        let git = ReleaseGit(self.host.runner.clone());
        Ok(match release.request(&git, &env, &self.host.ctx.home, repo, commit, &start_release_deploy) {
            "started" => Release::Started,
            "already" => Release::Already,
            _ => Release::Off,
        })
    }

    fn push_main_after_land(&self, repo: &str) -> Option<Option<String>> {
        Some(match push_main_to_origin(&PushRepo(&self.host), repo, None) {
            Ok(MainPush::Ok { .. }) => None,
            Ok(MainPush::Failed { reason }) | Err(reason) => Some(reason),
        })
    }

    fn is_server_repo(&self, repo: &str) -> bool {
        let Some(app) = self.host.app.upgrade() else { return false };
        topics_server_tasks_api::is_server_repo(&app.root, &PathBuf::from(repo))
    }

    fn queue_mode(&self, task_id: &str) -> QueueMode {
        self.desk().map_or(QueueMode::Unknown, |desk| desk.merge_queue_mode(task_id))
    }

    fn main_red_stop(&self, project_id: &str) -> Result<Option<String>, String> {
        let Some(repo) = self.host.board_repo_path(project_id) else { return Ok(None) };
        let spawn: Arc<dyn Spawn> = Arc::new(RunnerSpawn(self.host.runner.clone()));
        let github = Arc::new(Gh { spawn: spawn.clone(), home: repo.clone() });
        let port = RealMainCi::new(&repo, self.review()?, github, spawn);
        let now = topics_server_core::js::now_ms();
        self.host.wait(async move { ci::main_red_stop(&port, now).await })?.map_err(|e| e.to_string())
    }

    fn sight_ok_hold(&self, card: Option<&CardBundle>, task_id: &str, project_id: &str) -> Result<Option<String>, String> {
        let hold = self.hold_card(card)?;
        let review = self.review()?;
        let approvers = sight::approvers_from(std::env::var("TOPICS_SIGHT_OK_APPROVERS").ok().as_deref());
        let enabled = self.delegation_on(project_id);
        // The note is written after the hold is decided: one per verdict.
        let found = std::sync::Mutex::new(None);
        let trace = |given: &sight::DelegatedSightOk| {
            *found.lock().unwrap_or_else(|p| p.into_inner()) = Some(given.clone());
            Ok(())
        };
        let reason = self.host.wait(async {
            let delegation = sight::Delegation { enabled, trace: Some(&trace) };
            sight::sight_ok_hold_of(&*review, hold.as_ref(), task_id, Some(&*review), &approvers, Some(delegation)).await
        })?;
        if let Some(given) = found.into_inner().unwrap_or_else(|p| p.into_inner()) {
            let marker = format!("[verdict:{}]", given.verdict_id.as_deref().unwrap_or(&given.reviewer));
            let noted = card
                .is_some_and(|b| b.comments.iter().any(|c| c["kind"] == json!("review-note") && c["content"].as_str().is_some_and(|t| t.contains(&marker))));
            if !noted {
                let proofs: Vec<&str> = given.proofs.iter().map(|p| p.rsplit('/').next().unwrap_or_default()).collect();
                let content = format!(
                    "{}: ha rivisto {}, verdetto «unire», prove: {} {marker}", // allow-italian: text a person reads
                    topics_server_agents_around::services::sight_ok_delegation::DELEGATED_NOTE_HEAD,
                    given.reviewer,
                    proofs.join(", "),
                );
                let note = json!({ "taskId": task_id, "kind": "review-note", "content": content });
                if let Err(error) = self.reap_port("svc_add_comment", &[note]) {
                    eprintln!("[sight-ok] delegated note not written: {error}");
                }
            }
        }
        Ok(reason.map(str::to_string))
    }

    fn sight_delegated(&self, task_id: &str, project_id: &str) -> bool {
        if !self.delegation_on(project_id) {
            return false;
        }
        let Ok(review) = self.review() else { return false };
        let Ok(Value::Object(_)) = self.reap_port("svc_get", &[json!(task_id), json!(project_id)]) else { return false };
        let (Ok(board), id, project) = (self.board(), task_id.to_string(), project_id.to_string()) else { return false };
        let Ok(Some(found)) = board.read(move |svc| svc.get(&id, Some(&project))) else { return false };
        let card = serde_json::to_value(found).and_then(serde_json::from_value::<sight::HoldCard>);
        card.is_ok_and(|card| sight::delegated_sight_of_card(&*review, &card).is_some())
    }

    fn realign_for_checks(&self, task_id: &str) -> Option<Result<topics_server_landing::auto_merge::RealignOutcome, String>> {
        Some(self.desk().and_then(|desk| desk.realign(task_id)))
    }

    fn commits_since(&self, cwd: &str, since: &str) -> Option<Vec<CommitFiles>> {
        let log = self.git(cwd, &["log", "--no-merges", "--name-only", "--format=%x01%H", &format!("{since}..HEAD"), "--not", "origin/main"]);
        if log.code != 0 {
            return None;
        }
        let commit = |block: &str| {
            let mut lines = block.lines().map(str::trim).filter(|l| !l.is_empty());
            let sha = lines.next()?.to_string();
            serde_json::from_value(json!({ "sha": sha, "files": lines.collect::<Vec<_>>() })).ok()
        };
        Some(log.stdout.split('\u{1}').filter_map(commit).collect())
    }
}

/// Git as the release request asks it.
struct ReleaseGit(Arc<BoundedRunner>);

impl topics_server_system_around::integrations::ports::Git for ReleaseGit {
    fn git(&self, cwd: &str, args: &[&str], _env: &[(&str, &str)]) -> Result<topics_server_system_around::integrations::ports::GitOut, String> {
        let timeout = if args.first() == Some(&"fetch") { timeouts::WRITE } else { timeouts::QUERY };
        let mut words = vec!["git", "-C", cwd];
        words.extend_from_slice(args);
        let out = self.0.run(&Command { argv: &words, env: &[("GIT_TERMINAL_PROMPT", "0")], timeout, ..Default::default() });
        Ok(topics_server_system_around::integrations::ports::GitOut { code: out.code, stdout: out.stdout, stderr: out.stderr })
    }
}

impl FlowRouter for HostPorts {
    fn patch(&self, pathname: &str, body: &Value, headers: &[(&str, String)]) -> Result<Option<u16>, String> {
        let api = self.host.find::<TasksApi>("server-tasks-api::TasksApi::handle")?;
        let request = Request {
            method: "PATCH".into(),
            path: pathname.into(),
            headers: headers.iter().map(|(k, v)| (k.to_string(), v.clone())).collect(),
            body: body.to_string().into_bytes(),
            ..Default::default()
        };
        let Some(outcome) = self.host.within(|| api.handle(&request)) else { return Ok(None) };
        for job in outcome.after {
            self.spawn(job);
        }
        Ok(Some(outcome.reply.status))
    }

    /// Empty when it cannot be minted: the router refuses it.
    fn session_token(&self, session: &str) -> String {
        topics_server_metering::machine::api::mint_session_token(&dirs::topics_home(), session).unwrap_or_else(|error| {
            eprintln!("[land] session token not minted: {error}");
            String::new()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::App;
    use std::process::Command as Program;
    use std::sync::atomic::{AtomicU32, Ordering};
    use topics_server_core::rusqlite::Connection;
    use topics_server_core::Ctx;

    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            static NEXT: AtomicU32 = AtomicU32::new(0);
            let path = std::env::temp_dir().join(format!("wire-flow-host-{name}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
            std::fs::create_dir_all(&path).unwrap();
            Self(topics_server_core::paths::real(&path).unwrap())
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// An app on a database with the real schema.
    fn app(folder: &Folder) -> Arc<App> {
        let data = folder.0.join("data");
        let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
        drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
        let file = topics_server_db::database_file_path(&data, false);
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = Ctx {
            db: topics_server_core::Db::new(Some(file), [topics_server_core::SOLE_WRITER.to_string()]),
            home: folder.0.join("home"),
            data_dir: data,
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        App::build(ctx, folder.0.clone(), 1)
    }

    fn sql(app: &Arc<App>, statements: String) {
        let db = Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
        db.busy_timeout(Duration::from_secs(10)).unwrap();
        db.execute_batch(&format!("PRAGMA foreign_keys = OFF; {statements}")).unwrap();
    }

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = Program::new("git").args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"]).args(args).current_dir(dir).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim_end().to_owned()
    }

    /// `main` with one commit, and `topics/card` that adds `card.txt`.
    fn repository(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        git(dir, &["init", "-q", "-b", "main"]);
        git(dir, &["config", "core.autocrlf", "false"]);
        git(dir, &["config", "user.name", "t"]);
        git(dir, &["config", "user.email", "t@example.invalid"]);
        let commit = |file: &str| {
            std::fs::write(dir.join(file), "one\n").unwrap();
            git(dir, &["add", file]);
            git(dir, &["commit", "-qm", file]);
        };
        commit("work.txt");
        git(dir, &["switch", "-qc", "topics/card"]);
        commit("card.txt");
        git(dir, &["switch", "-q", "main"]);
    }

    /// A card of the registered repository, delivered on `topics/card`.
    fn delivered_card(app: &Arc<App>, repo: &Path) {
        let path = repo.to_string_lossy();
        let board = topics_server_usage::projects::project_id_for_path(&path);
        sql(
            app,
            format!(
                "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p1','r','r','{path}','x','x');
                 INSERT INTO tasks (id, project_id, text, created_at, updated_at, delivery_branch, delivery_commit, status)
                   VALUES ('t1','{board}','x','x','x','topics/card','{}','review');",
                git(repo, &["rev-parse", "topics/card"])
            ),
        );
    }

    fn ports(app: &Arc<App>) -> HostPorts {
        HostPorts::new(app.services.get::<LandingDesk>().host.clone())
    }

    fn column(app: &Arc<App>, name: &str) -> Option<String> {
        app.ctx.db.read_blocking(|db| db.query_row(&format!("SELECT CAST({name} AS TEXT) FROM tasks WHERE id = 't1'"), [], |r| r.get(0))).unwrap()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_commit_is_confirmed_on_main_only_when_git_says_so() {
        let folder = Folder::new("confirm");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        let (ports, dir) = (ports(&app), repo.to_string_lossy().into_owned());
        let ask = |commit: &str| ports.confirm_landed_on_main(&dir, commit).unwrap().unwrap();
        assert_eq!(ask(&git(&repo, &["rev-parse", "main"])), Some(true));
        assert_eq!(ask(&git(&repo, &["rev-parse", "topics/card"])), Some(false));
        assert_eq!(ask("0123456789012345678901234567890123456789"), None);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_stamps_of_a_land_are_written_on_the_card() {
        let folder = Folder::new("stamp");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        delivered_card(&app, &repo);
        let ports = ports(&app);
        ports.mark_land_pending("t1").unwrap();
        assert_eq!((column(&app, "landing_state").as_deref(), column(&app, "landing_witnessed")), (Some("unlanded"), Some("0".into())));
        ports.stamp_landing("t1", "landed").unwrap();
        assert_eq!((column(&app, "landing_state").as_deref(), column(&app, "landing_witnessed")), (Some("landed"), Some("1".into())));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_push_of_main_that_is_not_a_fast_forward_is_refused() {
        let folder = Folder::new("push");
        let app = app(&folder);
        let (origin, repo, other) = (folder.0.join("origin.git"), folder.0.join("repo"), folder.0.join("other"));
        repository(&repo);
        std::fs::create_dir_all(&origin).unwrap();
        git(&origin, &["init", "-q", "--bare", "-b", "main"]);
        git(&repo, &["remote", "add", "origin", &origin.to_string_lossy()]);
        git(&repo, &["push", "-q", "origin", "main"]);
        git(&folder.0, &["clone", "-q", &origin.to_string_lossy(), &other.to_string_lossy()]);
        std::fs::write(other.join("work.txt"), "theirs\n").unwrap();
        git(&other, &["commit", "-qam", "theirs"]);
        git(&other, &["push", "-q", "origin", "main"]);
        std::fs::write(repo.join("work.txt"), "ours\n").unwrap();
        git(&repo, &["commit", "-qam", "ours"]);
        let (theirs, ours) = (git(&origin, &["rev-parse", "main"]), git(&repo, &["rev-parse", "main"]));

        let refused = ports(&app).push_main_after_land(&repo.to_string_lossy()).unwrap();
        assert!(refused.is_some(), "a diverged main was pushed");
        assert_eq!(git(&origin, &["rev-parse", "main"]), theirs);
        assert_eq!(git(&repo, &["rev-parse", "main"]), ours);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_reap_after_a_land_keeps_a_dirty_worktree_and_says_why() {
        let folder = Folder::new("reap");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        delivered_card(&app, &repo);
        let tree = folder.0.join("tree");
        git(&repo, &["worktree", "add", "-q", &tree.to_string_lossy(), "topics/card"]);
        std::fs::write(tree.join("card.txt"), "unsaved\n").unwrap();
        sql(
            &app,
            format!(
                "INSERT INTO worktrees (id, project_id, name, branch_name, mode, abs_path, status, created_at, updated_at)
                   VALUES ('w1','p1','one','topics/card','branch','{}','ready','x','x');
                 INSERT INTO task_attempts (id, task_id, idx, worktree_id, state, created_at) VALUES ('a1','t1',0,'w1','done','x');",
                tree.display()
            ),
        );
        ports(&app).reap_after_land("t1", "landed").unwrap();
        assert_eq!(std::fs::read_to_string(tree.join("card.txt")).unwrap(), "unsaved\n");
        let said: String = app.ctx.db.read_blocking(|db| db.query_row("SELECT content FROM task_comments WHERE task_id = 't1'", [], |r| r.get(0))).unwrap();
        assert!(said.contains("Worktree NON ripulito"), "{said}"); // allow-italian: the line on the card
    }
}
