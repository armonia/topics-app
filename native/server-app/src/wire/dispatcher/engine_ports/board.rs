//! The ports over stored facts: attempts, fallback moves, resume probes, the
//! memory queue, and the two sweeps of the card service.

use std::collections::HashMap;
use std::process::Stdio;
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, OptionalExtension};
use topics_server_dispatcher::api::Task;
use topics_server_dispatcher::carryover::{probe_resume_git, ProbeInput};
use topics_server_dispatcher::ports::{HostPorts, PortError, PortFuture, PortResult, TaskStore};
use topics_server_dispatcher::ports_fallback::FallbackPorts;
use topics_server_dispatcher::ports_fanout::FanoutPorts;
use topics_server_dispatcher::ports_helpers::{BoxFut, GitOutput, ResumeGit};
use topics_server_dispatcher::ports_launch::LaunchPorts;
use topics_server_dispatcher::ports_queue::{MemoryQueueHost, QueuePorts};
use topics_server_dispatcher::ports_reconcile::{ReconcilePorts, StuckCallbacks};
use topics_server_dispatcher::ports_resume::ResumePorts;
use topics_server_dispatcher::ports_tick::TickPorts;
use topics_server_fleet::nodes::run_rules;
use topics_server_prompt::memory_gate::{memory_queue_snapshot, HistoryPoint};
use topics_server_prompt::ports::memory_gate::{MemoryQueuePorts, QueueCard};
use topics_server_providers::core::stop_reason;
use topics_server_review::api::ci::{github_gate, github_lane, is_github_call};
use topics_server_shared::server::ask_user_bridge::AskUserBridge;
use topics_server_shared::shared::{free_models, workflow};
use topics_server_tasks::pure::task_coding_models::{self, Session};
use topics_server_tasks::side::cards::{spend_cap, stuck, CardService};
use topics_server_tasks::side::runs::attempts::{self, BindAttemptPatch, FinishAttemptPatch};
use topics_server_tasks::{AddCommentArgs, ListTasksInput, TaskComment, TaskError, UpdateArgs};

use super::{failed, lock, not_wired_once, DispatcherHost};

/// `SPAWN_TIMEOUT.query`.
const GIT_DEADLINE: Duration = Duration::from_secs(30);
const PACE_ENV: &str = "TOPICS_CLOUD_PACE_RELEASE_MINUTES";

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn session(value: &Value) -> Session {
    Session {
        provider: text(value, "provider").map(str::to_string),
        model: text(value, "model").map(str::to_string),
        topics_routing: value.get("topicsRouting").and_then(Value::as_bool),
    }
}

fn classify(message: &str) -> Value {
    serde_json::to_value(stop_reason::classify_turn_error(message, None))
        .unwrap_or_else(|_| json!({ "end": "error", "detail": message }))
}

impl DispatcherHost {
    fn human_hold(&self, session_key: &str) -> bool {
        // Permission panels have no bridge in this process: only questions are seen.
        match self.app.services.find::<AskUserBridge>() {
            Some(asks) => asks.has_pending_ask(session_key),
            None => {
                not_wired_once("server-shared::AskUserBridge");
                false
            }
        }
    }

    fn attempts_json(&self, task_id: &str) -> PortResult<Vec<Value>> {
        let rows = self.read_db(|c| attempts::list(c, task_id).map_err(failed))?;
        rows.iter().map(|row| serde_json::to_value(row).map_err(failed)).collect()
    }

    fn finish_attempt(&self, id: &str, patch: Value) -> PortResult<()> {
        let patch: FinishAttemptPatch = serde_json::from_value(patch).map_err(failed)?;
        let (id, board) = (id.to_string(), self.task_board()?);
        self.write_db(move |c| attempts::finish(c, &*board, &id, &patch).map(drop).map_err(failed))
    }

    /// A card pinned to another computer while this process has no remote lane:
    /// launched here it would run where Bun never runs it.
    pub(in crate::wire::dispatcher) fn waits_for_its_node(&self, card: &Task) -> bool {
        if self.node_ports().is_some() || text(card, "agentId").is_some() {
            return false;
        }
        let Some(machine) = text(card, "machineId") else { return false };
        if card.get("stayLocal").and_then(Value::as_bool) == Some(true) && text(card, "status") == Some("todo") {
            return false;
        }
        let address = self.read_db(|c| {
            c.query_row("SELECT base_url FROM machines WHERE id = ?", [machine], |r| r.get::<_, Option<String>>(0))
                .optional()
                .map_err(failed)
        });
        match address {
            Ok(address) => address.flatten().is_some_and(|url| !url.is_empty()),
            Err(_) => true,
        }
    }
}

impl TickPorts for DispatcherHost {
    fn stop_cards_over_cap(&self, cards: &[Task]) -> Vec<String> {
        let id_of = |card: &Task| text(card, "id").map(str::to_string);
        let mut stopped: Vec<String> = cards.iter().filter(|c| self.waits_for_its_node(c)).filter_map(id_of).collect();
        if !stopped.is_empty() {
            not_wired_once("server-dispatcher::RemoteNodePorts (cards pinned to a paired computer are not launched)");
        }
        let ready: Vec<topics_server_tasks::Task> =
            cards.iter().filter_map(|c| serde_json::from_value(c.clone()).ok()).collect();
        let env: HashMap<String, String> =
            std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect();
        let checked = self.task_board().and_then(|board| {
            self.off_runtime(move |_| {
                let ports = board.clone();
                board.write(move |svc| Ok(spend_cap::stop_cards_over_cap(svc, &*ports, &ready, &env, true))).map_err(failed)
            })?
        });
        match checked {
            Ok(ids) => stopped.extend(ids),
            Err(error) => {
                // The ceiling could not be read: nothing launches on a guess.
                self.log("card ceiling not applied: nothing launches this round", Some(&error.message));
                stopped = cards.iter().filter_map(id_of).collect();
            }
        }
        stopped
    }
    fn publish_dispatch_block(&self, floor: Option<&str>, day_spend: Option<&str>, pressure: Option<&str>) -> Option<String> {
        self.signal().publish(floor, day_spend, pressure, None)
    }
    fn is_node_child_run(&self, task: &Value) -> bool {
        run_rules::is_node_child_run(text(task, "claudeTaskId"), text(task, "baseBranch"), text(task, "dispatchWeight"))
    }
}

impl FanoutPorts for DispatcherHost {
    fn has_attempts(&self) -> bool {
        true
    }
    fn attempt_list(&self, task_id: &str) -> PortResult<Vec<Value>> {
        self.attempts_json(task_id)
    }
    fn attempt_create(&self, input: Value) -> PortResult<Value> {
        let task = text(&input, "taskId").ok_or_else(|| PortError::new("attempt without taskId"))?.to_string();
        let idx = input.get("idx").and_then(Value::as_i64).ok_or_else(|| PortError::new("attempt without idx"))?;
        let model = text(&input, "model").map(str::to_string);
        let board = self.task_board()?;
        let row = self.write_db(move |c| attempts::create(c, &*board, &task, idx, model.as_deref()).map_err(failed))?;
        serde_json::to_value(row.ok_or_else(|| PortError::new("attempt not created"))?).map_err(failed)
    }
    fn attempt_bind(&self, id: &str, patch: Value) -> PortResult<()> {
        let patch: BindAttemptPatch = serde_json::from_value(patch).map_err(failed)?;
        let (id, board) = (id.to_string(), self.task_board()?);
        self.write_db(move |c| attempts::bind(c, &*board, &id, &patch).map(drop).map_err(failed))
    }
    fn attempt_finish(&self, id: &str, patch: Value) -> PortResult<()> {
        self.finish_attempt(id, patch)
    }
    fn attempt_clear(&self, task_id: &str) -> PortResult<()> {
        let task = task_id.to_string();
        self.write_db(move |c| attempts::clear(c, &task).map_err(failed))
    }
    fn attempt_set_no_local_checks_reservation(&self, task_id: &str, reservation_gb: f64) -> PortResult<()> {
        let task = task_id.to_string();
        self.write_db(move |c| attempts::set_no_local_checks_reservation(c, &task, Some(reservation_gb)).map_err(failed))
    }
    fn has_delete_worktree(&self) -> bool {
        self.has_worktrees()
    }
    fn awaits_human(&self, task: &Value) -> bool {
        workflow::awaits_human(text(task, "status").unwrap_or_default(), text(task, "stage"))
    }
    fn attempt_has_work(&self, attempt: &Value) -> bool {
        // Unreadable counts as work: its worktree is then kept.
        serde_json::from_value(attempt.clone())
            .map_or(true, |a| topics_server_tasks::pure::task_attempt::attempt_has_work(&a))
    }
    fn format_fanout_comment(&self, rows: &[Value]) -> String {
        let rows: Vec<_> = rows.iter().filter_map(|r| serde_json::from_value(r.clone()).ok()).collect();
        topics_server_tasks::pure::task_attempt::format_fanout_comment(&rows)
    }
}

impl FallbackPorts for DispatcherHost {
    fn fallback_moves_list(&self) -> PortResult<Vec<(String, Value)>> {
        self.read_db(|c| {
            let mut query = c.prepare("SELECT task_id, from_model, engine, to_model, effort FROM task_fallback_moves").map_err(failed)?;
            let rows = query
                .query_map([], |r| {
                    let text = |i| r.get::<_, Option<String>>(i);
                    Ok((r.get::<_, String>(0)?, json!({ "from": text(1)?, "engine": text(2)?, "to": text(3)?, "effort": text(4)? })))
                })
                .and_then(|rows| rows.collect())
                .map_err(failed)?;
            Ok(rows)
        })
    }
    fn fallback_move_set(&self, task_id: &str, entry: Value) -> PortResult<()> {
        let task = task_id.to_string();
        let field = |key: &str| text(&entry, key).map(str::to_string);
        let (from, engine, to, effort) = (field("from"), field("engine"), field("to"), field("effort"));
        self.write_db(move |c| {
            c.execute(
                "INSERT OR REPLACE INTO task_fallback_moves (task_id, from_model, engine, to_model, effort, moved_at) VALUES (?, ?, ?, ?, ?, ?)",
                params![task, from, engine, to, effort, topics_server_core::js::iso_time(topics_server_core::js::now_ms())],
            )
            .map(drop)
            .map_err(failed)
        })
    }
    fn fallback_move_delete(&self, task_id: &str) -> PortResult<()> {
        let task = task_id.to_string();
        self.write_db(move |c| c.execute("DELETE FROM task_fallback_moves WHERE task_id = ?", [task]).map(drop).map_err(failed))
    }
    fn plan_usage(&self, now_ms: i64) -> Option<Value> {
        serde_json::to_value(self.holds()?.plan_usage(now_ms as f64)?).ok()
    }
    fn is_provider_held(&self, provider: &str, now_ms: i64) -> bool {
        self.holds().is_some_and(|h| h.is_provider_held(provider, now_ms as f64))
    }
    fn is_free_model_id(&self, model: &str) -> bool {
        free_models::is_free_model_id(Some(model))
    }
    fn newest_claude_sonnet(&self) -> String {
        topics_server_native_agent::access::newest_claude_id("sonnet")
    }
}

impl ResumeGit for DispatcherHost {
    fn git<'a>(&'a self, cwd: &'a str, args: &'a [&'a str], timeout_ms: Option<u64>) -> BoxFut<'a, GitOutput> {
        Box::pin(async move { git(cwd, args, timeout_ms).await })
    }
}

async fn git(cwd: &str, args: &[&str], timeout_ms: Option<u64>) -> GitOutput {
    let refused = |out: String| GitOutput { code: -1, out };
    let argv: Vec<String> = std::iter::once("git").chain(args.iter().copied()).map(str::to_string).collect();
    if is_github_call(&argv) {
        if let Err(why) = github_gate().acquire(github_lane(&argv)).await {
            return refused(why);
        }
    }
    let mut command = tokio::process::Command::new("git");
    command.args(args).current_dir(cwd).env("GIT_TERMINAL_PROMPT", "0").stdin(Stdio::null()).kill_on_drop(true);
    let deadline = timeout_ms.map_or(GIT_DEADLINE, Duration::from_millis);
    match tokio::time::timeout(deadline, command.output()).await {
        Err(_) => refused("timeout".into()),
        Ok(Err(error)) => refused(error.to_string()),
        Ok(Ok(out)) => match out.status.code() {
            Some(code) => GitOutput { code, out: String::from_utf8_lossy(&out.stdout).into_owned() },
            None => refused(String::from_utf8_lossy(&out.stderr).into_owned()),
        },
    }
}

impl LaunchPorts for DispatcherHost {
    fn classify_turn_error(&self, message: &str) -> Value {
        classify(message)
    }
    fn reused_session_routing(&self, value: Option<&str>, of: &Value, stored: Option<bool>) -> bool {
        task_coding_models::reused_session_routing(value, Some(&session(of)), stored)
    }
    fn reused_session_route_conflict(&self, value: Option<&str>, of: Option<&Value>, stored: Option<bool>) -> Option<String> {
        task_coding_models::reused_session_route_conflict(value, of.map(session).as_ref(), stored).map(str::to_string)
    }
    fn task_model_matches_session(&self, value: Option<&str>, of: Option<&Value>, stored: Option<bool>) -> bool {
        task_coding_models::task_model_matches_session(value, of.map(session).as_ref(), stored)
    }
    fn has_topic_model_selection(&self) -> bool {
        true
    }
    /// `HostPorts::abort_turn` answers only by aborting, so it is not probed:
    /// it is there exactly when the chat's headless turns are.
    fn has_abort_turn(&self) -> bool {
        self.app.services.find::<crate::wire::chat::Headless>().is_some()
    }
    fn is_human_hold(&self, session_key: &str) -> bool {
        self.human_hold(session_key)
    }
    fn has_resume_probe(&self) -> bool {
        true
    }
    fn resume_probe(&self, project_store_id: &str, worktree_id: &str, branch: &str, base_branch: &str) -> PortFuture<PortResult<Option<Value>>> {
        let found = self.read_db(|c| {
            let repo = c
                .query_row("SELECT path FROM projects WHERE id = ?", [project_store_id], |r| r.get::<_, Option<String>>(0))
                .optional()
                .map_err(failed)?
                .flatten();
            let worktree = c
                .query_row("SELECT abs_path, base_ref FROM worktrees WHERE id = ?", [worktree_id], |r| {
                    Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?))
                })
                .optional()
                .map_err(failed)?;
            Ok((repo, worktree.unwrap_or_default()))
        });
        // A name git would read as an option is no branch: `fetch origin --upload-pack=..` runs a program.
        if branch.starts_with('-') || base_branch.starts_with('-') {
            self.log("resume probe refused: a branch name starts with a dash", None);
            return Box::pin(async { Ok(None) });
        }
        let (branch, base_branch) = (branch.to_string(), base_branch.to_string());
        let host = DispatcherHost { app: self.app.clone() };
        Box::pin(async move {
            let (repo, (worktree_path, recorded_base)) = found?;
            let Some(repo) = repo.filter(|r| !r.is_empty()) else { return Ok(None) };
            let facts = probe_resume_git(
                &host,
                ProbeInput {
                    repo_path: &repo,
                    worktree_path: worktree_path.as_deref(),
                    branch: &branch,
                    base_branch: &base_branch,
                    recorded_base: recorded_base.as_deref(),
                    fetch_timeout_ms: None,
                },
            )
            .await;
            serde_json::to_value(facts).map(Some).map_err(failed)
        })
    }
    fn has_revive_worktree(&self) -> bool {
        self.has_worktrees()
    }
}

impl ResumePorts for DispatcherHost {
    fn resume_classify_turn_error(&self, message: &str) -> Value {
        classify(message)
    }
    fn resume_is_human_hold(&self, session_key: &str) -> bool {
        self.human_hold(session_key)
    }
    fn resume_can_abort_turn(&self) -> bool {
        LaunchPorts::has_abort_turn(self)
    }
    fn resume_held_block(&self, task_id: &str, row_reason: Option<&str>) -> bool {
        self.signal().held_resume(task_id, row_reason).is_some()
    }
    fn resume_day_spend_sentence(&self, day_block: &str) -> String {
        topics_server_capacity::api::day_spend_sentence(day_block)
    }
    fn resume_cloud_pace_release_ms(&self) -> i64 {
        let minutes = std::env::var(PACE_ENV).ok().and_then(|v| v.trim().parse::<f64>().ok()).filter(|m| m.is_finite() && *m > 0.0);
        (minutes.unwrap_or(10.0) * 60_000.0) as i64
    }
    fn resume_attempts(&self, task_id: &str) -> PortResult<Vec<Value>> {
        self.attempts_json(task_id)
    }
    fn resume_finish_attempt(&self, attempt_id: &str, patch: Value) -> PortResult<()> {
        self.finish_attempt(attempt_id, patch)
    }
}

/// The engine's closures as the memory queue of `server-prompt` asks them.
struct Queue<'a>(&'a dyn MemoryQueueHost);

fn queue_card(value: Value) -> Result<QueueCard, String> {
    serde_json::from_value(value).map_err(|e| e.to_string())
}

impl MemoryQueuePorts for Queue<'_> {
    fn queue_cards(&self, ids: &[String]) -> Result<Vec<QueueCard>, String> {
        self.0.queue_cards(ids)?.into_iter().map(queue_card).collect()
    }
    fn active_task_ids(&self) -> Result<Vec<String>, String> {
        Ok(self.0.active_task_ids())
    }
    fn waiter_ids(&self) -> Result<Vec<String>, String> {
        self.0.waiter_ids()
    }
    fn can_wait(&self, card: &QueueCard) -> Result<bool, String> {
        // The engine reads the whole card, not the queue's cut of it.
        let full = self.0.queue_cards(std::slice::from_ref(&card.id))?;
        Ok(full.first().is_some_and(|c| self.0.can_wait(c)))
    }
    fn board_order(&self, project_ids: &[String]) -> Result<Vec<String>, String> {
        Ok(self.0.board_order(project_ids))
    }
    fn memory_reading(&self) -> Option<(Option<f64>, Option<i64>)> {
        let reading = self.0.memory_reading()?;
        Some((reading.get("freeGB").and_then(Value::as_f64), reading.get("at").and_then(Value::as_f64).map(|at| at as i64)))
    }
    fn held_latest_gb(&self) -> Option<f64> {
        self.0.held_memory()?.get("latestGB").and_then(Value::as_f64)
    }
    fn memory_history(&self) -> Result<Vec<HistoryPoint>, String> {
        let Some(history) = self.0.memory_history() else { return Ok(Vec::new()) };
        let points = history.as_array().cloned().unwrap_or_default();
        Ok(points
            .iter()
            .filter_map(|p| {
                Some(HistoryPoint {
                    at: p.get("at")?.as_f64()?,
                    free_gb: p.get("freeGB")?.as_f64()?,
                    running: p.get("running").and_then(Value::as_f64),
                })
            })
            .collect())
    }
    fn memory_consumers(&self) -> Result<Vec<(String, f64)>, String> {
        let Some(list) = self.0.memory_consumers() else { return Ok(Vec::new()) };
        let list = list.as_array().cloned().unwrap_or_default();
        Ok(list.iter().filter_map(|c| Some((c.get("label")?.as_str()?.to_string(), c.get("gb")?.as_f64()?))).collect())
    }
    fn cost_gb(&self, card: Option<&QueueCard>) -> Result<f64, String> {
        let project = card.map(|c| c.project_id.as_str());
        let weight = card.and_then(|c| c.dispatch_weight.as_ref()).and_then(Value::as_str);
        Ok(self.0.cost_gb(project, weight))
    }
    fn start_gb(&self) -> Result<f64, String> {
        Ok(self.0.start_gb())
    }
}

impl QueuePorts for DispatcherHost {
    fn memory_queue_snapshot(&self, host: &dyn MemoryQueueHost) -> Value {
        memory_queue_snapshot(&Queue(host)).unwrap_or_else(|error| {
            self.log("memory queue snapshot failed", Some(&error));
            Value::Null
        })
    }
    fn memory_queue_emit(&self, task: &Value, host: &dyn MemoryQueueHost) {
        let frame = lock(&self.state().memory_queue).frame(task.clone());
        host.broadcast_task(frame);
    }
    fn memory_queue_notify(&self, host: &dyn MemoryQueueHost) {
        let Ok(snapshot) = memory_queue_snapshot(&Queue(host)) else { return };
        // The lock is let go before the host is asked: it may come back here.
        let changed = lock(&self.state().memory_queue).notify(&snapshot);
        if changed.is_empty() {
            return;
        }
        match host.cards_by_ids(&changed) {
            Ok(cards) => {
                for card in cards {
                    self.memory_queue_emit(&card, host);
                }
            }
            Err(error) => self.log("memory queue not announced", Some(&error)),
        }
    }
}

/// The card service for the stuck sweep: reads on a reader, writes on a plain
/// thread, so the sweep's requeue may write in between.
struct Cards<'a>(&'a DispatcherHost);

fn dead(error: PortError) -> TaskError {
    TaskError::new("database", error.message)
}

impl CardService for Cards<'_> {
    fn get(&self, task_id: &str, project_id: Option<&str>) -> Result<Option<(topics_server_tasks::Task, Vec<TaskComment>)>, TaskError> {
        let board = self.0.task_board().map_err(dead)?;
        board.read(|svc| CardService::get(svc, task_id, project_id))
    }
    fn list(&self, input: &ListTasksInput) -> Result<Vec<topics_server_tasks::Task>, TaskError> {
        let board = self.0.task_board().map_err(dead)?;
        let mut cards = board.read(|svc| CardService::list(svc, input))?;
        // A pinned card is judged by its machine's seats, which the board's ports
        // cannot count yet: judged without them it would be moved on a guess.
        cards.retain(|c| c.machine_id.as_deref().is_none_or(str::is_empty));
        // A card a person holds, or whose work is a person's, is not stuck: it is theirs.
        cards.retain(|c| !self.0.agent_barred(&c.id).unwrap_or(true));
        Ok(cards)
    }
    fn update(&self, args: &UpdateArgs) -> Result<topics_server_tasks::Task, TaskError> {
        let _ = args;
        Err(TaskError::new("database", "the stuck sweep does not update cards"))
    }
    fn add_comment(&self, args: &AddCommentArgs) -> Result<TaskComment, TaskError> {
        let board = self.0.task_board().map_err(dead)?;
        let args = AddCommentArgs {
            task_id: args.task_id.clone(),
            author: args.author.clone(),
            kind: args.kind.clone(),
            content: args.content.clone(),
            ..Default::default()
        };
        self.0.off_runtime(move |_| board.write(move |svc| CardService::add_comment(svc, &args))).map_err(dead)?
    }
}

impl ReconcilePorts for DispatcherHost {
    fn reconcile_sweep_stuck_cards(&self, input: Value, callbacks: StuckCallbacks<'_>) -> PortResult<Vec<Value>> {
        let board = self.task_board()?;
        let machines = input.get("machines").and_then(Value::as_array).cloned().unwrap_or_default();
        let load_of = |id: &str| i64::from((callbacks.load_of)(id));
        let context = stuck::StuckContext {
            ports: &*board,
            now_ms: input.get("nowMs").and_then(Value::as_i64).unwrap_or_else(topics_server_core::js::now_ms),
            machines: &machines,
            load_of: &load_of,
            busy: callbacks.busy,
        };
        let spoke = stuck::sweep_stuck_cards(&Cards(self), &context, callbacks.requeue).map_err(failed)?;
        spoke.iter().map(|s| serde_json::to_value(s).map_err(failed)).collect()
    }
}
