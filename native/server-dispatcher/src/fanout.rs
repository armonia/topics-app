//! `task-dispatcher-fanout.ts`: several attempts at one card, and the worktree
//! cleanup they share with the launch.

use std::future::{poll_fn, Future};
use std::pin::Pin;
use std::rc::Rc;
use std::task::Poll;

use serde_json::{json, Value};

use crate::api::Task;
use crate::engine::Engine;
use crate::launch::{add_stats, billable, num, put, start, Started};
use crate::ports::{PortError, PortResult, ResolvedProject};
use crate::support::{self, utf16_prefix, CHIP_BLOCKED, CHIP_FAILED, CHIP_WORKING, DEFAULT_AUTO_EFFORT};
use crate::types::{text, TaskExt};

#[derive(Default)]
pub struct FanoutState {}

#[derive(Clone)]
struct AttemptOptions {
    timeout_ms: Value,
    idle_ms: Value,
    effort: String,
    auto_effort: bool,
    mcp: Option<String>,
    model: Option<String>,
    provider: Option<String>,
    topics_routing: Option<Value>,
}

/// What one attempt leaves: the reason it was held before starting, or nothing.
type Attempted = PortResult<Option<String>>;

/// `Promise.allSettled`: every future is polled in order, the first time too.
async fn all_settled<T>(futures: Vec<Pin<Box<dyn Future<Output = T> + '_>>>) -> Vec<T> {
    let mut slots: Vec<(Option<Pin<Box<dyn Future<Output = T> + '_>>>, Option<T>)> = futures.into_iter().map(|f| (Some(f), None)).collect();
    poll_fn(|cx| {
        let mut open = false;
        for (future, result) in &mut slots {
            let Some(running) = future else { continue };
            match running.as_mut().poll(cx) {
                Poll::Ready(value) => {
                    *result = Some(value);
                    *future = None;
                }
                Poll::Pending => open = true,
            }
        }
        if open {
            Poll::Pending
        } else {
            Poll::Ready(())
        }
    })
    .await;
    slots.into_iter().filter_map(|(_, result)| result).collect()
}

impl Engine {
    /// Launches an already claimed fan-out: `n` attempts, then the comparison.
    /// It holds one in-flight slot; the cap pays through `reserved_slots`, taken
    /// before this returns.
    pub fn launch_fan_out(self: &Rc<Self>, task_id: &str, n: u32, settings: Value, resolved: ResolvedProject) -> Started<()> {
        start(self.clone().run_fan_out(task_id.to_string(), n, settings, resolved))
    }

    /// A fan-out a restart cut: the turns died, the worktrees did not.
    pub fn recover_orphaned_fan_out(self: &Rc<Self>, task_id: &str) -> Started<()> {
        let engine = self.clone();
        let task_id = task_id.to_string();
        start(async move {
            // Takes the slot: a second sweep must not recover the same round.
            let run_id = engine.begin_run(&task_id, "");
            engine.run_orphan_recovery(&task_id).await;
            engine.end_run(&task_id, run_id);
        })
    }

    /// Drops an attempt's worktree. With `preserve_work` a worktree that holds
    /// work is left to the GC: deleting it deletes its branch too.
    pub async fn cleanup_worktree(self: &Rc<Self>, worktree_id: &str, preserve_work: bool) {
        if !self.ports.has_delete_worktree() {
            return;
        }
        if preserve_work {
            if let Some(check) = self.ports.worktree_has_work(worktree_id) {
                // Not knowing does not authorize destroying.
                if check.await.unwrap_or(true) {
                    self.log(&format!("worktree {worktree_id} NON ripulito: contiene lavoro non su main \u{2014} lasciato alla GC")); // allow-italian: dispatcher log
                    return;
                }
            }
        }
        if let Some(delete) = self.ports.delete_worktree(worktree_id) {
            if let Err(err) = delete.await {
                self.log_error(&format!("worktree cleanup failed for {worktree_id}"), &err);
            }
        }
    }

    async fn run_attempt(self: &Rc<Self>, task: &Task, idx: u32, total: u32, opts: AttemptOptions, resolved: &ResolvedProject) -> Attempted {
        let ports = self.ports.clone();
        let task_id = task.id();
        let row = ports.attempt_create(json!({ "taskId": task_id, "idx": idx, "model": opts.model }))?;
        let attempt = text(&row, "id").unwrap_or("").to_string();
        let mut worktree: Option<String> = None;
        let mut session_key = String::new();
        let t0 = self.clock();
        let mut usage0 = None;
        let routed = match (&opts.provider, &opts.model) {
            (Some(p), Some(m)) => Some(ports.task_model_value(p, m)),
            (_, m) => m.clone(),
        };

        let turn: PortResult<Result<Option<String>, String>> = async {
            let mut born = json!({});
            put(&mut born, "baseBranch", text(task, "baseBranch"));
            put(&mut born, "publishedOnly", support::is_mirror_card(Some(task)).then_some(true));
            if born.as_object().is_some_and(|o| o.is_empty()) {
                born = Value::Null;
            }
            let store = resolved.project_store_id.as_deref().unwrap_or("");
            let Some(create) = ports.create_worktree(store, born) else { return Err(PortError::new("createWorktree is not a function")) };
            let id = create.await?;
            worktree = Some(id.clone());
            if let Some(wait) = self.task_plan_wait(task, routed.as_deref(), true, false) {
                if let Err(err) = ports.attempt_finish(&attempt, json!({ "state": "failed", "error": wait.reason })) {
                    self.log_error(&format!("fan-out: held attempt {attempt} not recorded"), &err);
                }
                self.cleanup_worktree(&id, true).await;
                return Ok(Err(wait.reason));
            }
            let branch = ports.worktree_branch(&id);
            let title = task.get("text").and_then(Value::as_str).unwrap_or("");
            let language = self.lang_for(task.project_id());
            let mut topic_opts = json!({
                "name": format!("{} · tentativo {idx}", utf16_prefix(title, 44)), // allow-italian: topic name
                "projectPath": resolved.path,
                "worktreeId": id,
                "systemPrompt": support::role_prompt(&*ports, Some(&language)),
                "effort": opts.effort,
            });
            put(&mut topic_opts, "model", opts.model.clone());
            put(&mut topic_opts, "provider", opts.provider.clone());
            put(&mut topic_opts, "topicsRouting", opts.topics_routing.clone());
            put(&mut topic_opts, "mcpPolicy", (opts.mcp.as_deref() != Some("inherit")).then_some("bridge-only"));
            let topic = ports.create_topic(topic_opts)?;
            session_key = topic.session_key.clone();
                self.release_heat_place(task_id, &session_key);
            ports.attempt_bind(&attempt, json!({ "topicId": topic.topic_id, "worktreeId": id, "branch": branch }))?;
            if opts.model.is_some() {
                let mut args = json!({ "taskId": task_id, "model": routed });
                put(&mut args, "effort", opts.auto_effort.then(|| opts.effort.clone()));
                ports.set_model(args)?;
            }
            // Attempt 1 holds the card's deep link until the person picks.
            if idx == 1 {
                let _ = ports.bind_topic(json!({ "taskId": task_id, "topicId": topic.topic_id }));
            }
            usage0 = self.anchor_usage(task_id, &session_key, opts.model.as_deref());
            let kickoff = self.build_fanout_kickoff(task, idx, total);
            let turn_opts = json!({ "timeoutMs": opts.timeout_ms, "idleMs": opts.idle_ms, "contextMode": "full" });
            let end = ports.run_turn(&session_key, &kickoff, turn_opts).await?.filter(|e| !e.is_null());
            Ok(Ok(end.filter(|e| text(e, "end") != Some("end_turn")).map(|e| ports.describe_turn_end(&e))))
        }
        .await;

        let failure = match turn {
            Ok(Err(held)) => return Ok(Some(held)),
            Ok(Ok(failure)) => failure,
            Err(err) => {
                if let Some(pending) = self.pending_provider_reason(&err).filter(|p| !p.is_empty() && session_key.is_empty()) {
                    ports.attempt_finish(&attempt, json!({ "state": "failed", "error": pending }))?;
                    if let Some(id) = &worktree {
                        self.cleanup_worktree(id, true).await;
                    }
                    return Ok(Some(pending));
                }
                // A hard gate is the same answer for all N: it goes up to whoever parks the card.
                if let Some(blocked) = self.permanent_setup_block(&err).filter(|b| !b.is_empty() && session_key.is_empty()) {
                    if let Err(e) = ports.attempt_finish(&attempt, json!({ "state": "failed", "error": blocked })) {
                        self.log_error(&format!("fan-out: esito del tentativo {idx} non salvato"), &e); // allow-italian: dispatcher log
                    }
                    if let Some(id) = &worktree {
                        self.cleanup_worktree(id, true).await;
                    }
                    return Err(err);
                }
                self.log_error(&format!("fan-out: tentativo {idx} del task {task_id} caduto"), &err); // allow-italian: dispatcher log
                Some(ports.describe_turn_end(&ports.classify_turn_error(&err.message)))
            }
        };

        // The photograph is taken even on failure: a timed-out turn may have committed good work.
        let mut stats = None;
        if let Some(read) = worktree.as_deref().and_then(|id| ports.attempt_stats(id)) {
            match read.await {
                Ok(read) => stats = read,
                Err(err) => self.log_error(&format!("fan-out: diffstat del tentativo {idx} non leggibile"), &err), // allow-italian: dispatcher log
            }
        }
        let usage = if session_key.is_empty() { None } else { self.session_usage(&session_key) };
        let tokens = billable(usage.as_ref()).zip(billable(usage0.as_ref())).map_or(0.0, |(now, then)| (now - then).max(0.0));
        let mut patch = json!({
            "state": if failure.is_some() { "failed" } else { "delivered" },
            "summary": self.last_agent_words(&session_key),
            "error": failure,
            "agentMs": self.clock() - t0,
            "agentTokens": num(tokens),
        });
        add_stats(&mut patch, stats.as_ref());
        if let Err(err) = ports.attempt_finish(&attempt, patch) {
            self.log_error(&format!("fan-out: esito del tentativo {idx} non salvato"), &err); // allow-italian: dispatcher log
        }
        // A fan-out costs the sum of its attempts: the ledger keeps one row per session.
        if !session_key.is_empty() {
            self.book_usage_floor(task_id, &session_key, opts.model.as_deref());
        }
        Ok(None)
    }

    /// Prunes the worktrees and chats of a card's attempts (the winner stays).
    async fn reap_attempts(self: &Rc<Self>, task_id: &str, keep_selected: bool) {
        if !self.ports.has_attempts() {
            return;
        }
        let Ok(rows) = self.ports.attempt_list(task_id) else { return };
        for row in rows {
            if keep_selected && text(&row, "state") == Some("selected") {
                continue;
            }
            if let Some(worktree) = text(&row, "worktreeId") {
                self.cleanup_worktree(worktree, false).await;
            }
            // Worktree first: a live topic on a pruned worktree is a frozen session.
            if let Some(topic) = text(&row, "topicId") {
                let _ = self.ports.archive_topic(topic);
            }
        }
    }

    /// Every attempt closed: the comparison in the thread, then review or park.
    async fn close_fan_out(self: &Rc<Self>, task_id: &str, n: usize, orphaned: bool) {
        let rows = match self.ports.attempt_list(task_id) {
            Ok(rows) => rows,
            Err(err) => return self.log_error(&format!("fan-out: rilettura tentativi fallita per {task_id}"), &err), // allow-italian: dispatcher log
        };
        if !rows.iter().any(|a| self.ports.attempt_has_work(a)) {
            // Nobody produced anything: a failed round, not a delivery.
            self.reap_attempts(task_id, false).await;
            let current = match self.ports.get(task_id, None) {
                Ok(found) => found.and_then(|f| f.get("task").cloned()).filter(|t| !t.is_null()),
                Err(err) => return self.log_error(&format!("fan-out: park fallito per {task_id}"), &err), // allow-italian: dispatcher log
            };
            let cap = current.as_ref().map_or(support::DEFAULT_RETRY_CAP, |t| self.attempt_cap(t));
            let attempts = current.as_ref().and_then(|t| t.get("dispatchAttempts")).and_then(Value::as_f64).unwrap_or(f64::from(cap));
            // A server restart is not the agent's fault: it costs no attempt.
            let exhausted = !orphaned && attempts >= f64::from(cap);
            let reason = if orphaned {
                format!("Il server è ripartito mentre il fan-out girava e nessuno dei {n} tentativi aveva committato: rimesso in coda (il riavvio non consuma un tentativo).") // allow-italian: card thread text
            } else {
                let noun = if n == 1 { "tentativo" } else { "tentativi" }; // allow-italian: card thread text
                let next = if exhausted { "Parcheggiato in backlog." } else { "Rimesso in coda." }; // allow-italian: card thread text
                format!("Fan-out chiuso: {n} {noun}, nessuno ha prodotto modifiche committate. {next}") // allow-italian: card thread text
            };
            let mut args = json!({ "taskId": task_id, "requeue": !exhausted, "parkState": CHIP_FAILED, "reason": reason });
            put(&mut args, "rollbackAttempt", orphaned.then_some(true));
            if let Err(err) = self.release_and_emit(args, true) {
                self.log_error(&format!("fan-out: park fallito per {task_id}"), &err); // allow-italian: dispatcher log
            }
            return;
        }
        let reason = self.ports.format_fanout_comment(&rows);
        match self.ports.deliver_to_review_by_system(json!({ "taskId": task_id, "reason": reason, "cause": "fanout" })) {
            Ok(delivered) => {
                self.emit(&delivered);
                self.ring_review_ready(&delivered);
            }
            Err(err) => self.log_error(&format!("fan-out: consegna in review fallita per {task_id}"), &err), // allow-italian: dispatcher log
        }
    }

    /// Only a card that waits on a PERSON rings.
    pub(crate) fn ring_review_ready(self: &Rc<Self>, task: &Task) {
        if !self.ports.awaits_human(task) {
            return;
        }
        let title = text(task, "text").unwrap_or("Task");
        let mut frame = json!({ "type": "task:review-ready", "taskTitle": title, "reason": "system-delivered" });
        put(&mut frame, "projectId", task.get("projectId").cloned());
        put(&mut frame, "taskId", task.get("id").cloned());
        self.ports.broadcast(frame);
    }

    async fn run_orphan_recovery(self: &Rc<Self>, task_id: &str) {
        let Ok(rows) = self.ports.attempt_list(task_id) else { return };
        let stale: Vec<Value> = rows.into_iter().filter(|a| text(a, "state") == Some("running")).collect();
        for row in &stale {
            let id = text(row, "id").unwrap_or("");
            let mut stats = None;
            if let Some(read) = text(row, "worktreeId").and_then(|w| self.ports.attempt_stats(w)) {
                stats = read.await.ok().flatten();
            }
            let session = text(row, "topicId").map(|t| format!("topic:{}", utf16_prefix(t, 8))).unwrap_or_default();
            let mut patch = json!({
                "state": "failed",
                "summary": self.last_agent_words(&session),
                "error": "il server è ripartito mentre il tentativo lavorava", // allow-italian: attempt error
            });
            add_stats(&mut patch, stats.as_ref());
            if let Err(err) = self.ports.attempt_finish(id, patch) {
                self.log_error(&format!("fan-out: chiusura del tentativo orfano {id} fallita"), &err); // allow-italian: dispatcher log
            }
        }
        let total = self.ports.attempt_list(task_id).map_or(stale.len(), |rows| rows.len());
        self.close_fan_out(task_id, total, true).await;
    }

    async fn run_fan_out(self: Rc<Self>, task_id: String, n: u32, settings: Value, resolved: ResolvedProject) {
        let task_id = task_id.as_str();
        let run_id = self.begin_run(task_id, "");
        let extra = i64::from(n) - 1;
        self.core.shared.borrow_mut().reserved_slots += extra;
        if let Err(err) = self.fan_out_body(task_id, run_id, n, &settings, &resolved).await {
            if let Err(again) = self.fan_out_failed(task_id, &err).await {
                self.log_error(&format!("fan-out fallito per il task {task_id}"), &again); // allow-italian: dispatcher log
            }
        }
        {
            let mut shared = self.core.shared.borrow_mut();
            shared.reserved_slots = (shared.reserved_slots - extra).max(0);
        }
        self.end_run(task_id, run_id);
    }

    async fn fan_out_body(self: &Rc<Self>, task_id: &str, run_id: u64, n: u32, settings: &Value, resolved: &ResolvedProject) -> PortResult<()> {
        let ports = self.ports.clone();
        let Some(task) = ports.get(task_id, None)?.and_then(|f| f.get("task").cloned()).filter(|t| !t.is_null()) else { return Ok(()) };
        // The previous round's worktrees are pruned before N more are opened.
        self.reap_attempts(task_id, true).await;
        let _ = ports.attempt_clear(task_id);

        // ONE model for every attempt: the fan-out compares routes, not providers.
        let selection = task.model().or_else(|| settings.get("model").and_then(Value::as_str)).map(str::to_string);
        let requested = ports.task_model_selection(selection.as_deref());
        let mut model = text(&requested, "model").map(str::to_string);
        let mut provider = text(&requested, "provider").map(str::to_string);
        let board_effort = text(settings, "effort").unwrap_or("").to_string();
        let auto = board_effort == "auto";
        let concrete = model.is_some();
        let mut effort = match text(&task, "modelEffort") {
            Some(own) if auto && concrete => own.to_string(),
            _ if auto => DEFAULT_AUTO_EFFORT.to_string(),
            _ => board_effort.clone(),
        };
        if !concrete {
            let mut options = json!({ "effort": board_effort });
            put(&mut options, "topicsRouting", settings.get("topicsRouting").cloned());
            if let Some(pick) = ports.pick_auto_model(&task, selection.as_deref(), options) {
                let picked = pick.await?;
                if auto {
                    effort = picked.get("effort").and_then(Value::as_str).unwrap_or(DEFAULT_AUTO_EFFORT).to_string();
                }
                if self.absorb_weight(&task, picked.get("weight").and_then(Value::as_str)) {
                    return Ok(());
                }
                provider = picked.get("provider").and_then(Value::as_str).map(str::to_string);
                model = picked.get("model").and_then(Value::as_str).map(str::to_string);
            }
        }

        if self.defer_held_launch(&task, model.as_deref())? {
            return Ok(());
        }

        let working = ports.set_dispatch_state(json!({ "taskId": task_id, "state": CHIP_WORKING }))?;
        self.emit(&working);
        let content = format!("Fan-out: {n} agenti partono in parallelo su questo task, ognuno nel proprio worktree e nella propria chat. A fine giro li trovi qui a confronto: ne scegli uno e gli altri vengono buttati."); // allow-italian: card thread text
        let _ = ports.add_comment(json!({ "taskId": task_id, "author": "system", "kind": "service", "content": content }));

        let minutes = |key: &str| num(settings.get(key).and_then(Value::as_f64).unwrap_or(0.0).max(1.0) * 60_000.0);
        let opts = AttemptOptions {
            timeout_ms: minutes("timeoutMin"),
            idle_ms: minutes("idleMin"),
            effort,
            auto_effort: auto,
            mcp: text(settings, "mcp").map(str::to_string),
            model,
            provider,
            topics_routing: settings.get("topicsRouting").cloned(),
        };
        // All settled, not all: one blowing up must not leave its siblings uncollected.
        let attempts = (1..=n)
            .map(|i| Box::pin(self.run_attempt(&task, i, n, opts.clone(), resolved)) as Pin<Box<dyn Future<Output = Attempted> + '_>>)
            .collect();
        // One clock for the card, not one per attempt: they run at the same time,
        // and the estimate is how long the card takes.
        self.start_work(task_id);
        let results = all_settled(attempts).await;
        // Buried or replaced while running: not ours any more.
        if !self.owns_run(task_id, run_id) {
            return Ok(());
        }
        self.stop_work(task_id);
        let blocked = results.iter().find_map(|r| r.as_ref().err().and_then(|e| self.permanent_setup_block(e)).filter(|b| !b.is_empty()));
        let started = results.iter().any(|r| matches!(r, Ok(None)));
        if let Some(reason) = blocked.filter(|_| !started) {
            self.release_and_emit(json!({ "taskId": task_id, "requeue": false, "rollbackAttempt": true, "parkState": CHIP_BLOCKED, "reason": reason }), true)?;
            self.reap_attempts(task_id, false).await;
            return Ok(());
        }
        // Only an entirely unstarted batch refunds its claim.
        if results.iter().all(|r| matches!(r, Ok(Some(_)))) {
            if let Some(Ok(Some(held))) = results.first() {
                let queued = self.release_and_emit(json!({ "taskId": task_id, "requeue": true, "rollbackAttempt": true, "reason": held }), true)?;
                self.mark_plan_wait(&queued, held)?;
                return Ok(());
            }
        }
        self.close_fan_out(task_id, n as usize, false).await;
        Ok(())
    }

    async fn fan_out_failed(self: &Rc<Self>, task_id: &str, err: &PortError) -> PortResult<()> {
        self.log_error(&format!("fan-out fallito per il task {task_id}"), err); // allow-italian: dispatcher log
        if let Some(pending) = self.pending_provider_reason(err).filter(|p| !p.is_empty()) {
            return self.defer_pending_provider(task_id, &pending);
        }
        if err.code.as_deref() == Some("task_model_unavailable") {
            self.release_and_emit(json!({ "taskId": task_id, "requeue": false, "rollbackAttempt": true, "parkState": CHIP_BLOCKED, "reason": err.message }), true)?;
            return Ok(());
        }
        if let Ok(found) = self.ports.get(task_id, None) {
            let task = found.and_then(|f| f.get("task").cloned()).filter(|t| !t.is_null());
            let cap = task.as_ref().map_or(support::DEFAULT_RETRY_CAP, |t| self.attempt_cap(t));
            let attempts = task.as_ref().and_then(|t| t.get("dispatchAttempts")).and_then(Value::as_f64).unwrap_or(f64::from(cap));
            let exhausted = attempts >= f64::from(cap);
            let reason = if exhausted {
                "Avvio del fan-out fallito ripetutamente. Parcheggiato in backlog." // allow-italian: park reason
            } else {
                "Avvio del fan-out fallito, task rimesso in coda." // allow-italian: requeue reason
            };
            let _ = self.release_and_emit(json!({ "taskId": task_id, "requeue": !exhausted, "parkState": CHIP_FAILED, "reason": reason }), true);
        }
        self.reap_attempts(task_id, false).await;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::fake::{with_engine, Fake};
    use crate::ports::ResolvedProject;

    /// Crosses the queue and admission parts.
    #[test]
    fn a_fan_out_reserves_its_seats_at_once_and_opens_n_sessions() {
        with_engine(Fake::new(), |engine, fake| async move {
            fake.add_card("c1", "p", json!({ "status": "in_progress", "dispatchAttempts": 1 }));
            let project = ResolvedProject { path: "/repo".into(), project_store_id: Some("store".into()) };
            let settings = json!({ "timeoutMin": 20, "idleMin": 10, "effort": "medium", "mcp": "full" });
            let launched = engine.launch_fan_out("c1", 3, settings, project);
            assert_eq!(engine.core.shared.borrow().reserved_slots, 2);
            let running = tokio::task::spawn_local(launched);
            for _ in 0..20 {
                tokio::task::yield_now().await;
            }
            assert_eq!(fake.state().turns.len(), 3);
            fake.finish_turns();
            let _ = running.await;
            assert_eq!(engine.core.shared.borrow().reserved_slots, 0);
            assert!(engine.core.in_flight.borrow().is_empty());
        });
    }
}
