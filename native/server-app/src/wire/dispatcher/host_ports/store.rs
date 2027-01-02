//! `TaskStore`: the card service of this process (`super::tasks::Board`). Reads
//! take a reader; writes go to the board's writer on a thread of their own
//! (`on_board`), because the engine thread is inside a runtime already.

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_core::step_owners;
use topics_server_dispatcher::ports::{PortError, PortResult, TaskStore};
use topics_server_tasks::{AddCommentArgs, ListTasksInput, ReviewDecisionArgs, Sweep, Task, TaskComment, TaskError, TaskService, UpdateArgs};

use super::super::super::review::{beside_the_loop, on_board};
use super::super::super::tasks::Board;
use super::super::DispatcherHost;
use super::delivery;

fn card_error(error: TaskError) -> PortError {
    PortError { message: error.message, code: Some(error.code), name: None }
}

fn bad_json(error: serde_json::Error) -> PortError {
    PortError::new(error.to_string())
}

fn task(card: Task) -> PortResult<Value> {
    serde_json::to_value(card).map_err(bad_json)
}

fn tasks(cards: Vec<Task>) -> PortResult<Vec<Value>> {
    cards.into_iter().map(task).collect()
}

fn comment(note: TaskComment) -> PortResult<Value> {
    serde_json::to_value(note).map_err(bad_json)
}

fn count(n: i64) -> u32 {
    u32::try_from(n.max(0)).unwrap_or(u32::MAX)
}

/// The JSON the TS builds, read as the service's arguments.
macro_rules! typed {
    ($args:expr) => {
        serde_json::from_value($args).map_err(|e| PortError::new(format!("dispatcher arguments: {e}")))
    };
}

fn needed<'a>(args: &'a Value, key: &str) -> PortResult<&'a str> {
    args.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or_else(|| PortError::new(format!("dispatcher arguments: no {key}")))
}

fn opt<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

/// Absent, `null`, or a text.
fn patch<'a>(args: &'a Value, key: &str) -> Option<Option<&'a str>> {
    args.get(key).map(Value::as_str)
}

fn texts(args: &Value, key: &str) -> Vec<String> {
    args.get(key).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect()
}

impl DispatcherHost {
    pub(super) fn card_board(&self) -> PortResult<Arc<Board>> {
        self.app.services.find::<Board>().ok_or_else(|| PortError::new(super::not_wired("server-tasks::TaskService (wire::tasks::Board)")))
    }

    pub(super) fn read_card<T>(&self, f: impl FnOnce(&TaskService) -> topics_server_tasks::Result<T>) -> PortResult<T> {
        self.card_board()?.read(f).map_err(card_error)
    }

    pub(super) fn write_card<T: Send + 'static>(&self, f: impl FnOnce(&TaskService) -> topics_server_tasks::Result<T> + Send + 'static) -> PortResult<T> {
        on_board(self.card_board()?, f).map_err(PortError::new)
    }

    /// A write that keeps the service's error code.
    fn change<T: Send + 'static>(&self, f: impl FnOnce(&TaskService) -> topics_server_tasks::Result<T> + Send + 'static) -> PortResult<T> {
        self.write_card(move |svc| Ok(f(svc)))?.map_err(card_error)
    }

    fn changed(&self, f: impl FnOnce(&TaskService) -> topics_server_tasks::Result<Task> + Send + 'static) -> PortResult<Value> {
        task(self.change(f)?)
    }

    fn changed_opt(&self, f: impl FnOnce(&TaskService) -> topics_server_tasks::Result<Option<Task>> + Send + 'static) -> PortResult<Option<Value>> {
        self.change(f)?.map(task).transpose()
    }

    fn noted(&self, f: impl FnOnce(&TaskService) -> topics_server_tasks::Result<Option<TaskComment>> + Send + 'static) -> PortResult<Option<Value>> {
        self.change(f)?.map(comment).transpose()
    }

    /// A sweep that writes, with predicates that borrow the engine: they cannot
    /// cross to another thread, so they are asked first and the answers travel.
    /// Asked only for the boards the sweep has a card on: one of them looks for the
    /// folder of the board on the disk, and every beat did it for every board ever
    /// used. With no card to move nothing is written either.
    fn sweep_on(
        &self,
        sweep: Sweep,
        eligible: &dyn Fn(&str) -> bool,
        run: impl FnOnce(&TaskService, &dyn Fn(&str) -> bool) -> topics_server_tasks::Result<Vec<Task>> + Send + 'static,
    ) -> PortResult<Vec<Value>> {
        let boards = self.read_card(|svc| svc.sweep_boards(sweep))?;
        let yes: std::collections::HashSet<String> = boards.into_iter().filter(|p| eligible(p)).collect();
        if yes.is_empty() {
            return Ok(Vec::new());
        }
        tasks(self.change(move |svc| run(svc, &|p| yes.contains(p)))?)
    }
}

impl TaskStore for DispatcherHost {
    fn pr_waiters(&self, project_id: &str) -> PortResult<Vec<(String, i64)>> {
        self.read_card(|svc| svc.pr_waiters(project_id))
    }

    fn show_pr_wait(&self, task_id: &str) -> PortResult<Option<Value>> {
        let id = task_id.to_string();
        self.changed_opt(move |svc| svc.show_pr_wait(&id))
    }

    fn end_pr_wait(&self, task_id: &str, outcome: &str, successor: Option<i64>) -> PortResult<Option<Value>> {
        let (id, outcome) = (task_id.to_string(), outcome.to_string());
        self.changed_opt(move |svc| svc.end_pr_wait(&id, &outcome, successor))
    }

    fn get(&self, task_id: &str, project_id: Option<&str>) -> PortResult<Option<Value>> {
        let found = self.read_card(|svc| svc.get(task_id, project_id))?;
        found.map(|detail| serde_json::to_value(detail).map_err(bad_json)).transpose()
    }

    fn card(&self, task_id: &str) -> PortResult<Option<Value>> {
        let found = self.read_card(|svc| svc.card(task_id))?;
        found.map(|card| serde_json::to_value(card).map_err(bad_json)).transpose()
    }

    fn list(&self, input: Value) -> PortResult<Vec<Value>> {
        let input: ListTasksInput = typed!(input)?;
        tasks(self.read_card(|svc| svc.list(&input))?)
    }

    fn claim(&self, args: Value) -> PortResult<Option<Value>> {
        self.changed_opt(move |svc| svc.claim(&args))
    }

    fn release(&self, args: Value) -> PortResult<Value> {
        self.changed(move |svc| svc.release(&args))
    }

    fn update(&self, args: Value) -> PortResult<Value> {
        let args: UpdateArgs = typed!(args)?;
        self.changed(move |svc| svc.update(&args))
    }

    fn add_comment(&self, args: Value) -> PortResult<Value> {
        let args: AddCommentArgs = typed!(args)?;
        comment(self.change(move |svc| svc.add_comment(&args))?)
    }

    fn set_dispatch_state(&self, args: Value) -> PortResult<Value> {
        needed(&args, "taskId")?;
        self.changed(move |svc| svc.set_dispatch_state(opt(&args, "taskId").unwrap_or(""), opt(&args, "state"), patch(&args, "error")))
    }

    fn set_dispatch_weight(&self, args: Value) -> PortResult<Value> {
        needed(&args, "taskId")?;
        self.changed(move |svc| svc.set_dispatch_weight(opt(&args, "taskId").unwrap_or(""), opt(&args, "weight")))
    }

    fn set_model(&self, args: Value) -> PortResult<Value> {
        needed(&args, "taskId")?;
        self.changed(move |svc| svc.set_model(opt(&args, "taskId").unwrap_or(""), opt(&args, "model"), patch(&args, "effort")))
    }

    fn bind_topic(&self, args: Value) -> PortResult<Value> {
        let (task, topic) = (needed(&args, "taskId")?.to_string(), needed(&args, "topicId")?.to_string());
        let flag = |key: &str| args.get(key).and_then(Value::as_bool).unwrap_or(false);
        let (fresh, own) = (flag("freshSession"), flag("ownChat"));
        self.changed(move |svc| svc.bind_topic(&task, &topic, fresh, own))
    }

    fn bump_dispatch_attempt(&self, args: Value) -> PortResult<Option<Value>> {
        let task = needed(&args, "taskId")?.to_string();
        let max = args.get("maxAttempts").and_then(Value::as_f64).ok_or_else(|| PortError::new("dispatcher arguments: no maxAttempts"))? as i64;
        self.changed_opt(move |svc| svc.bump_dispatch_attempt(&task, max))
    }

    fn claim_interruption(&self, args: Value) -> PortResult<Option<Value>> {
        needed(&args, "taskId")?;
        self.noted(move |svc| {
            let text = |key: &str| opt(&args, key);
            svc.claim_interruption(text("taskId").unwrap_or(""), text("note").unwrap_or(""), text("by"), args.get("slot"))
        })
    }

    fn claim_nudge(&self, args: Value) -> PortResult<String> {
        let (task, text) = (needed(&args, "taskId")?.to_string(), needed(&args, "text")?.to_string());
        self.change(move |svc| svc.claim_nudge(&task, &text))
    }

    fn defer_for_wait(&self, args: Value) -> PortResult<Value> {
        let waiting = beside_the_loop(self.card_board()?, |board| board.defer_for_wait(&args)).map_err(PortError::new)?;
        task(waiting.map_err(card_error)?)
    }

    fn deliver_to_review_by_system(&self, args: Value) -> PortResult<Value> {
        delivery::deliver_to_review(self.card_board()?, &args)
    }

    fn note_stranded(&self, args: Value) -> PortResult<Option<Value>> {
        let (task, note) = (needed(&args, "taskId")?.to_string(), needed(&args, "note")?.to_string());
        self.noted(move |svc| svc.note_stranded(&task, &note))
    }

    fn overflow_to_machine(&self, args: Value) -> PortResult<Option<Value>> {
        self.changed_opt(move |svc| svc.overflow_to_machine(&args))
    }

    fn pending_reopen(&self, args: Value) -> PortResult<Option<Value>> {
        let task = needed(&args, "taskId")?;
        self.read_card(|svc| svc.pending_reopen(task))
    }

    fn owed_answers(&self, task_id: &str) -> Option<Value> {
        let owed = self.read_card(|svc| Ok(svc.owed_answers(task_id))).unwrap_or_else(|e| {
            eprintln!("[dispatcher] answers owed to {task_id} not read: {}", e.message);
            None
        })?;
        Some(json!({ "text": owed.text, "commentIds": owed.comment_ids, "answers": owed.answers }))
    }

    fn answers_handed_over(&self, task_id: &str, answers: &[Value]) -> PortResult<Option<Value>> {
        let (task_id, answers) = (task_id.to_string(), answers.to_vec());
        self.changed_opt(move |svc| svc.answers_handed_over(&task_id, &answers))
    }

    fn mirror_questions(&self, task_id: &str, listed: &[Value]) -> PortResult<Option<Value>> {
        let (task_id, listed) = (task_id.to_string(), listed.to_vec());
        self.changed_opt(move |svc| svc.mirror_questions(&task_id, &listed))
    }

    fn raise_agent_usage(&self, args: Value) -> PortResult<Value> {
        self.changed(move |svc| svc.raise_agent_usage(&args))
    }

    fn start_work(&self, task_id: &str, reason: Option<&str>) -> PortResult<Option<Value>> {
        let (task_id, reason) = (task_id.to_string(), reason.map(str::to_string));
        self.changed_opt(move |svc| svc.start_work(&task_id, reason.as_deref()))
    }

    fn book_work(&self, task_id: &str, went_on: bool) -> PortResult<Option<Value>> {
        let task_id = task_id.to_string();
        self.changed_opt(move |svc| svc.book_work(&task_id, went_on))
    }

    fn hold_work(&self, task_id: &str, reason: &str) -> PortResult<Option<Value>> {
        let (task_id, reason) = (task_id.to_string(), reason.to_string());
        self.changed_opt(move |svc| svc.hold_work(&task_id, &reason))
    }

    fn stop_work(&self, task_id: &str, last_alive_at: Option<i64>) -> PortResult<Option<Value>> {
        let task_id = task_id.to_string();
        self.changed_opt(move |svc| svc.stop_work(&task_id, last_alive_at))
    }

    fn work_clock_of(&self, task_id: &str) -> PortResult<Option<Value>> {
        self.read_card(|svc| svc.work_clock_of(task_id))
    }

    fn stop_forgotten_work(&self, running: &[String]) -> PortResult<Vec<Value>> {
        let running = running.to_vec();
        tasks(self.change(move |svc| svc.stop_forgotten_work(&|id| running.iter().any(|r| r == id)))?)
    }

    fn review_decision(&self, args: Value) -> PortResult<Value> {
        let args: ReviewDecisionArgs = typed!(args)?;
        self.changed(move |svc| svc.review_decision(&args))
    }

    fn settle_landed(&self, args: Value) -> PortResult<Option<Value>> {
        delivery::settle_landed(self.card_board()?, &args)
    }

    fn mark_interrupted(&self, args: Value) -> PortResult<u32> {
        let ids = texts(&args, "taskIds");
        let by = needed(&args, "by")?.to_string();
        Ok(count(self.change(move |svc| svc.mark_interrupted(&ids, &by))?))
    }

    fn agent_spend(&self) -> PortResult<Value> {
        self.read_card(|svc| svc.agent_spend())
    }

    fn agent_tokens_24h(&self) -> PortResult<f64> {
        self.read_card(|svc| svc.agent_tokens_24h())
    }

    fn quota_points_per_usd(&self) -> Option<f64> {
        crate::wire::metering::money::points_per_usd(&self.app)
    }

    fn agent_spend_clears_at(&self, cap_cents: f64) -> PortResult<Option<i64>> {
        Ok(self.read_card(|svc| svc.agent_spend_clears_at(cap_cents))?.map(|at| at as i64))
    }

    fn get_spend_caps(&self) -> PortResult<Value> {
        self.read_card(|svc| svc.get_spend_caps())
    }

    fn get_board_settings(&self, project_id: &str) -> PortResult<Value> {
        self.read_card(|svc| svc.get_board_settings(project_id))
    }

    fn update_board_settings(&self, project_id: &str, patch: Value) -> PortResult<Value> {
        let project = project_id.to_string();
        self.change(move |svc| svc.update_board_settings(&project, &patch))
    }

    fn get_global_auto_dispatch(&self) -> PortResult<bool> {
        self.read_card(|svc| svc.get_global_auto_dispatch())
    }

    fn get_global_cap(&self) -> PortResult<Value> {
        self.read_card(|svc| svc.get_global_cap())
    }

    fn boards_with_queued_todos(&self) -> PortResult<Vec<String>> {
        self.read_card(|svc| svc.boards_with_queued_todos())
    }

    fn cards_by_ids(&self, ids: &[String]) -> PortResult<Vec<Value>> {
        tasks(self.read_card(|svc| svc.cards_by_ids(ids))?)
    }

    fn queue_cards(&self, ids: &[String]) -> PortResult<Vec<Value>> {
        self.read_card(|svc| svc.queue_cards(ids))
    }

    fn count_on_machine(&self, machine_id: &str) -> PortResult<u32> {
        Ok(count(self.read_card(|svc| svc.count_on_machine(machine_id))?))
    }

    fn count_running_on_machine(&self, machine_id: &str, except_task_id: Option<&str>) -> PortResult<u32> {
        Ok(count(self.read_card(|svc| svc.count_running_on_machine(machine_id, except_task_id))?))
    }

    fn resting_on_machine(&self, machine_id: &str) -> PortResult<Vec<String>> {
        self.read_card(|svc| svc.resting_on_machine(machine_id))
    }

    fn framing_mark(&self, task_id: &str) -> PortResult<Option<Value>> {
        self.read_card(|svc| svc.framing_mark(task_id))
    }

    fn has_heavy_in_flight(&self) -> PortResult<bool> {
        self.read_card(|svc| svc.has_heavy_in_flight())
    }

    fn is_dispatch_blocked(&self, task_id: &str) -> PortResult<bool> {
        self.read_card(|svc| svc.is_dispatch_blocked(task_id))
    }

    fn agent_barred(&self, task_id: &str) -> PortResult<bool> {
        self.read_card(|svc| Ok(step_owners::agent_barred(svc.db, task_id)?))
    }

    fn list_blocked_by(&self, task_id: &str) -> PortResult<Vec<Value>> {
        tasks(self.read_card(|svc| svc.list_blocked_by(task_id))?)
    }

    fn live_agents(&self, scope: Option<Option<&str>>) -> PortResult<u32> {
        Ok(count(self.read_card(|svc| svc.live_agents(scope.flatten()))?))
    }

    fn memory_waiter_ids(&self) -> PortResult<Vec<String>> {
        self.read_card(|svc| svc.memory_waiter_ids())
    }

    fn project_paused(&self, project_id: Option<&str>) -> PortResult<bool> {
        self.read_card(|svc| svc.project_paused(project_id))
    }

    fn node_run_of(&self, task_id: &str) -> Option<String> {
        self.read_card(|svc| svc.node_run_of(task_id)).map_err(|e| eprintln!("[dispatcher] node run of {task_id}: {e}")).ok().flatten()
    }

    fn set_node_run(&self, task_id: &str, run_id: Option<&str>, briefed_at: Option<&str>) -> PortResult<()> {
        let (task, run, at) = (task_id.to_string(), run_id.map(str::to_string), briefed_at.map(str::to_string));
        self.change(move |svc| svc.set_node_run(&task, run.as_deref(), at.as_deref()))
    }

    fn node_run_briefed_at(&self, task_id: &str) -> Option<String> {
        self.read_card(|svc| svc.node_run_briefed_at(task_id)).map_err(|e| eprintln!("[dispatcher] node brief of {task_id}: {e}")).ok().flatten()
    }

    /// An unreadable row counts as open: no second run on a guess.
    fn node_run_is_open(&self, task_id: &str) -> bool {
        self.read_card(|svc| svc.node_run_is_open(task_id)).unwrap_or(true)
    }

    fn close_node_run(&self, task_id: &str) -> PortResult<()> {
        let task = task_id.to_string();
        self.change(move |svc| svc.close_node_run(&task))
    }

    /// An unreadable row counts as archived: nothing is done to it.
    fn is_archived(&self, task_id: &str) -> bool {
        self.read_card(|svc| svc.is_archived(task_id)).unwrap_or(true)
    }

    fn remember_attempt_branch(&self, task_id: &str, branch: &str) -> PortResult<()> {
        delivery::remember_attempt_branch(self.card_board()?, task_id, branch)
    }

    fn set_delivery_branch(&self, task_id: &str, branch: &str) -> PortResult<()> {
        delivery::set_delivery_branch(self.card_board()?, task_id, branch)
    }

    fn record_delivery(&self, args: Value) -> PortResult<()> {
        delivery::record_delivery(self.card_board()?, &args)
    }

    fn retired_node_runs(&self) -> PortResult<Vec<Value>> {
        self.read_card(|svc| svc.retired_node_runs())
    }

    fn sweep_machine_waited_out(&self, eligible: &dyn Fn(&str) -> bool) -> PortResult<Vec<Value>> {
        self.sweep_on(Sweep::MachineWaitedOut, eligible, |svc, yes| svc.sweep_machine_waited_out(yes))
    }

    fn sweep_parked_children(&self, by: Option<&str>, eligible: &dyn Fn(&str) -> bool) -> PortResult<Vec<Value>> {
        let by = by.map(str::to_string);
        self.sweep_on(Sweep::ParkedChildren, eligible, move |svc, yes| svc.sweep_parked_children(by.as_deref(), yes))
    }

    fn sweep_unowned_backlog(&self) -> PortResult<Vec<Value>> {
        tasks(self.change(|svc| svc.sweep_unowned_backlog())?)
    }

    fn chain_heal(&self, busy: &dyn Fn(&str) -> bool) -> PortResult<Value> {
        // `busy` is asked of card ids, before the write holds the connection.
        let held: std::collections::HashSet<String> =
            self.read_card(|svc| svc.chain_check())?.into_iter().flat_map(|b| [Some(b.task_id), b.at]).flatten().filter(|id| busy(id)).collect();
        let healed = self.change(move |svc| svc.chain_heal(&|id| held.contains(id)))?;
        serde_json::to_value(healed).map_err(bad_json)
    }

    fn sweep_unresolved_project_parked(&self, resolvable: &dyn Fn(&str) -> bool) -> PortResult<Vec<Value>> {
        self.sweep_on(Sweep::UnresolvedProject, resolvable, |svc, yes| svc.sweep_unresolved_project_parked(yes))
    }

    fn sweep_waited_out(&self, eligible: &dyn Fn(&str) -> bool, busy: &dyn Fn(&str) -> bool) -> PortResult<Vec<Value>> {
        // `busy` is asked of card ids.
        let waiting = self
            .app
            .ctx
            .db
            .read_blocking(|c| {
                let mut query = c.prepare("SELECT id FROM tasks WHERE archived = 0 AND status <> 'done'")?;
                let rows = query.query_map([], |r| r.get::<_, String>(0))?;
                rows.collect::<Result<Vec<_>, _>>()
            })
            .map_err(|e| PortError::new(e.to_string()))?;
        let held: std::collections::HashSet<String> = waiting.into_iter().filter(|id| busy(id)).collect();
        self.sweep_on(Sweep::WaitedOut, eligible, move |svc, yes| svc.sweep_waited_out(yes, &|id| held.contains(id)))
    }
}
