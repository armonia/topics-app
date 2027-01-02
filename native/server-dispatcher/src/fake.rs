//! In-memory ports for tests (and the parity driver, feature `fake`). The card
//! store lives behind one mutex, so `claim` is a real compare-and-set as in
//! `tasks/status.ts`. A turn stays open until `finish_turns`.
//!
//! A part that needs its own fake data keeps it in a type of its own and reads
//! it with `fake.other::<T>()`.

use std::any::{Any, TypeId};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use indexmap::IndexMap;
use serde_json::{json, Value};
use tokio::sync::watch;
use topics_server_core::js;

use crate::ports::{CreatedTopic, HostPorts, PortError, PortFuture, PortResult, ResolvedProject, TaskStore};
use crate::ports_core::CorePorts;
use crate::ports_helpers::{BoxFut, CostParts, FreeRules, GitOutput, Pricing, ResumeGit, SupportHost};

/// What the fake holds; tests may read and edit it through `state()`.
#[derive(Default)]
pub struct FakeState {
    /// Reply comments whoever asked already read from the card's thread.
    pub held_replies: Vec<String>,
    pub cards: IndexMap<String, Value>,
    pub comments: IndexMap<String, Vec<Value>>,
    pub board_settings: Value,
    pub global_cap: Value,
    /// `(session_key, content)` of every turn started.
    pub turns: Vec<(String, String)>,
    pub topics_created: u64,
    pub worktrees_created: u64,
    pub broadcasts: Vec<Value>,
    pub logs: Vec<String>,
    pub holds: HashMap<String, Value>,
    /// `(utilization, resets_at_ms)` of the five-hour window.
    pub window: Option<(f64, i64)>,
    pub client_chat: bool,
    pub client_chat_reads: u32,
    pub clock_offset_ms: i64,
    pub held_resume_blocks: HashMap<String, Value>,
    /// Parity: what the optional dependencies answer. A missing key is a dependency
    /// that is not wired, so the plain fake behaves as before.
    pub script: Value,
    /// Parity: every write and side effect, in order, as `[name, args]`.
    pub calls: Vec<Value>,
    /// What every `list` asked, and how many threads were read.
    pub listed: Vec<Value>,
    pub threads_read: usize,
}

/// Answers of the rules and hosts behind the ports, given from outside: the
/// parity driver asks Bun's own functions. `None` from the hook keeps the
/// simple default of the fake.
#[derive(Default)]
pub struct FakeRules(pub Mutex<Option<Rule>>);

pub type Rule = Arc<dyn Fn(&str, Value) -> Option<Value> + Send + Sync>;

pub struct Fake {
    state: Mutex<FakeState>,
    bag: Mutex<HashMap<TypeId, Arc<dyn Any + Send + Sync>>>,
    turns_open: watch::Sender<bool>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn arg<'a>(args: &'a Value, key: &str) -> &'a str {
    args.get(key).and_then(Value::as_str).unwrap_or("")
}

fn number(card: &Value, key: &str) -> f64 {
    card.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

fn set(card: &mut Value, key: &str, value: Value) {
    if let Some(object) = card.as_object_mut() {
        object.insert(key.to_string(), value);
    }
}

/// A port answer that arrives one scheduler turn later, as every `await` of the
/// TS does: without it concurrent work runs one item at a time.
pub(crate) fn later<T: Send + 'static>(value: T) -> PortFuture<T> {
    Box::pin(async move {
        tokio::task::yield_now().await;
        value
    })
}

/// A scripted failure: `{ message, code, name }`.
pub(crate) fn thrown(value: &Value) -> PortError {
    let text = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_string);
    PortError { message: text("message").unwrap_or_default(), code: text("code"), name: text("name") }
}

/// `{ "throw": message }` from a rule is a port that fails.
fn unless_thrown(answer: Value) -> PortResult<Value> {
    match answer.get("throw").and_then(Value::as_str) {
        Some(message) => Err(PortError::new(message)),
        None => Ok(answer),
    }
}

fn not_found(id: &str) -> PortError {
    PortError { message: format!("task {id} not found"), code: Some("not_found".into()), name: None }
}

impl FakeState {
    fn edit(&mut self, id: &str, change: impl FnOnce(&mut Value)) -> PortResult<Value> {
        let stamp = js::iso_time(js::now_ms() + self.clock_offset_ms);
        let card = self.cards.get_mut(id).ok_or_else(|| not_found(id))?;
        change(card);
        set(card, "updatedAt", stamp.into());
        Ok(card.clone())
    }

    /// A write of the work clock: `None` when the card is not there.
    fn clock(&mut self, id: &str, change: impl FnOnce(&mut Value, String)) -> PortResult<Option<Value>> {
        if !self.cards.contains_key(id) {
            return Ok(None);
        }
        let now = js::iso_time(js::now_ms() + self.clock_offset_ms);
        self.edit(id, |card| change(card, now)).map(Some)
    }

    fn settled(&self, id: &str) -> bool {
        self.cards.get(id).is_none_or(|b| {
            arg(b, "status") == "done"
                || b.get("archived").and_then(Value::as_bool) == Some(true)
                || (arg(b, "status") == "review" && arg(b, "landingState") == "landed")
        })
    }

    fn blocked(&self, card: &Value) -> bool {
        card.get("blockedByTaskId").and_then(Value::as_str).is_some_and(|b| !self.settled(b))
    }

    fn live(&self, project_id: Option<&str>) -> u32 {
        self.cards
            .values()
            .filter(|c| arg(c, "status") == "in_progress" && project_id.is_none_or(|p| arg(c, "projectId") == p))
            .count() as u32
    }

    fn comment(&mut self, id: &str, args: &Value) -> Value {
        let thread = self.comments.entry(id.to_string()).or_default();
        let mut comment = args.clone();
        set(&mut comment, "id", format!("{id}-{}", thread.len() + 1).into());
        thread.push(comment.clone());
        comment
    }
}

impl Fake {
    fn machine(&self) -> Arc<crate::ports_tick::FakeMachine> {
        self.other::<crate::ports_tick::FakeMachine>()
    }

    /// `args` is the JSON array of the arguments.
    pub fn rule(&self, name: &str, args: Value) -> Option<Value> {
        let rule = lock(&self.other::<FakeRules>().0).clone();
        rule.and_then(|rule| rule(name, args))
    }

    fn ready<T: Send + 'static>(value: T) -> PortFuture<PortResult<T>> {
        // A turn of the loop first: JavaScript never resumes an await in place.
        Box::pin(async move {
            tokio::task::yield_now().await;
            Ok(value)
        })
    }

    pub fn new() -> Arc<Fake> {
        let state = FakeState {
            board_settings: json!({
                "autoDispatch": true, "useWorktree": true, "dispatchRetryCap": 2, "dispatchRetryBackoffS": 60,
                "dispatchTimeoutMin": 20, "dispatchIdleMin": 10, "dispatchEffort": "medium", "dispatchMcp": "full",
                "dispatchModel": null, "dispatchFanOut": 1, "nightMode": false
            }),
            global_cap: json!({ "auto": false, "max": 10 }),
            ..Default::default()
        };
        Arc::new(Fake { state: Mutex::new(state), bag: Default::default(), turns_open: watch::Sender::new(true) })
    }

    pub fn state(&self) -> MutexGuard<'_, FakeState> {
        lock(&self.state)
    }

    pub fn other<T: Any + Send + Sync + Default>(&self) -> Arc<T> {
        let mut bag = lock(&self.bag);
        let slot = bag.entry(TypeId::of::<T>()).or_insert_with(|| Arc::new(T::default()));
        slot.clone().downcast::<T>().unwrap_or_default()
    }

    /// Records a write or a side effect.
    pub fn note(&self, name: &str, args: Value) {
        self.state().calls.push(json!([name, args]));
    }

    /// The scripted answer under `key`, `Null` when there is none.
    pub fn script(&self, key: &str) -> Value {
        self.state().script.get(key).cloned().unwrap_or(Value::Null)
    }

    fn scripted(&self, key: &str) -> bool {
        !self.script(key).is_null()
    }

    /// Takes the next item of a scripted list.
    pub fn take(&self, key: &str) -> Option<Value> {
        let mut state = self.state();
        let list = state.script.get_mut(key)?.as_array_mut()?;
        (!list.is_empty()).then(|| list.remove(0))
    }

    /// `script[key][id]`.
    fn answer(&self, key: &str, id: &str) -> Value {
        self.script(key).get(id).cloned().unwrap_or(Value::Null)
    }

    /// A card in `todo`, ready to be claimed; `extra` overrides any field.
    pub fn add_card(&self, id: &str, project_id: &str, extra: Value) {
        let mut card = json!({
            "id": id, "projectId": project_id, "text": id, "status": "todo", "priority": 1,
            "assignedTopicId": null, "dispatchState": null, "dispatchError": null, "dispatchAttempts": 0,
            "model": null, "blockedByTaskId": null, "createdAt": "2026-01-01T00:00:00.000Z"
        });
        if let Value::Object(extra) = extra {
            for (key, value) in extra {
                set(&mut card, &key, value);
            }
        }
        self.state().cards.insert(id.to_string(), card);
    }

    pub fn card(&self, id: &str) -> Value {
        self.state().cards.get(id).cloned().unwrap_or(Value::Null)
    }

    /// Ends every open turn with `end_turn`.
    pub fn finish_turns(&self) {
        let _ = self.turns_open.send_replace(false);
        let _ = self.turns_open.send_replace(true);
    }

    pub fn set_hold(&self, key: &str, hold: Value) {
        self.state().holds.insert(key.to_string(), hold);
    }

    pub fn set_window(&self, utilization: f64, resets_at_ms: i64) {
        self.state().window = Some((utilization, resets_at_ms));
    }

    pub fn set_client_chat(&self, live: bool) {
        self.state().client_chat = live;
    }

    pub fn advance(&self, ms: i64) {
        self.state().clock_offset_ms += ms;
    }
}

impl TaskStore for Fake {
    fn owed_answers(&self, task_id: &str) -> Option<Value> {
        Some(self.answer("owed", task_id)).filter(|owed| !owed.is_null())
    }
    fn answers_handed_over(&self, task_id: &str, answers: &[Value]) -> PortResult<Option<Value>> {
        self.note("answersHandedOver", json!([task_id, answers]));
        let mut state = self.state();
        let owed = &mut state.script["owed"][task_id];
        let left: Vec<Value> = owed["answers"].as_array().into_iter().flatten().filter(|a| !answers.iter().any(|b| b["id"] == a["id"])).cloned().collect();
        if left.is_empty() {
            *owed = Value::Null;
        } else {
            owed["text"] = left.iter().filter_map(|a| a["answer"].as_str()).collect::<Vec<_>>().join("\n").into();
            owed["answers"] = left.into();
        }
        Ok(None)
    }
    fn get(&self, task_id: &str, project_id: Option<&str>) -> PortResult<Option<Value>> {
        let mut state = self.state();
        state.threads_read += 1;
        Ok(state.cards.get(task_id).filter(|c| project_id.is_none_or(|p| arg(c, "projectId") == p)).map(|card| {
            json!({ "task": card, "comments": state.comments.get(task_id).cloned().unwrap_or_default(), "children": [] })
        }))
    }
    fn card(&self, task_id: &str) -> PortResult<Option<Value>> {
        Ok(self.state().cards.get(task_id).cloned())
    }
    fn list(&self, input: Value) -> PortResult<Vec<Value>> {
        self.state().listed.push(input.clone());
        if let Some(fail) = self.take("list").filter(|f| !f.is_null()) {
            return Err(thrown(&fail));
        }
        let wanted = |card: &Value, key: &str| match input.get(key).and_then(Value::as_str) {
            Some(value) => arg(card, key) == value,
            None => true,
        };
        Ok(self.state().cards.values().filter(|c| wanted(c, "projectId") && wanted(c, "status") && wanted(c, "dispatchState")).cloned().collect())
    }
    fn claim(&self, args: Value) -> PortResult<Option<Value>> {
        // One lock for the check and the write: the compare-and-set of the SQL.
        let mut state = self.state();
        let id = arg(&args, "taskId").to_string();
        let card = state.cards.get(&id).cloned().ok_or_else(|| not_found(&id))?;
        let flag = |key: &str| args.get(key).is_some_and(|v| v.as_bool().unwrap_or(!v.is_null()));
        let remote = flag("remote");
        let heavy = arg(&card, "dispatchWeight") == "heavy";
        let heavy_in_flight = state.cards.values().any(|c| arg(c, "status") == "in_progress" && arg(c, "dispatchWeight") == "heavy");
        if !remote && heavy_in_flight && !flag("noCheckExemption") {
            return Ok(None);
        }
        if flag("noCheckExemption") && heavy || !remote && heavy && args.get("machineIdle") == Some(&Value::Bool(false)) {
            return Ok(None);
        }
        let scope = (arg(&args, "scope") != "global").then(|| arg(&card, "projectId").to_string());
        if !remote && args.get("cap").and_then(Value::as_f64).is_some_and(|cap| f64::from(state.live(scope.as_deref())) >= cap) {
            return Ok(None);
        }
        let now = js::iso_time(js::now_ms() + state.clock_offset_ms);
        let free = arg(&card, "status") == "todo"
            && card.get("assignedTopicId").is_none_or(Value::is_null)
            && number(&card, "dispatchAttempts") < args.get("maxAttempts").and_then(Value::as_f64).unwrap_or(0.0)
            && card.get("dispatchDeferredUntil").and_then(Value::as_str).is_none_or(|until| until <= now.as_str())
            && card.get("scheduledBy").is_none_or(Value::is_null)
            && !state.blocked(&card);
        if !free {
            return Ok(None);
        }
        state
            .edit(&id, |c| {
                set(c, "assignedAgentId", args.get("agentId").cloned().unwrap_or(Value::Null));
                set(c, "status", "in_progress".into());
                set(c, "inProgressAt", now.into());
                set(c, "dispatchState", "starting".into());
                let attempts = number(c, "dispatchAttempts") as i64 + 1;
                set(c, "dispatchAttempts", attempts.into());
                set(c, "dispatchError", Value::Null);
                set(c, "dispatchDeferredUntil", Value::Null);
            })
            .map(Some)
    }
    fn release(&self, args: Value) -> PortResult<Value> {
        self.note("release", args.clone());
        let mut state = self.state();
        let id = arg(&args, "taskId").to_string();
        let done = state.cards.get(&id).is_some_and(|c| arg(c, "status") == "done");
        let flag = |key: &str| args.get(key).and_then(Value::as_bool) == Some(true);
        let reason = arg(&args, "reason").to_string();
        if !reason.trim().is_empty() {
            let author = args.get("by").and_then(Value::as_str).unwrap_or("system");
            let note = json!({ "author": author, "content": reason });
            state.comment(&id, &note);
        }
        state.edit(&id, |c| {
            set(c, "assignedTopicId", Value::Null);
            set(c, "assignedAgentId", Value::Null);
            if done {
                set(c, "dispatchState", Value::Null);
                set(c, "dispatchError", Value::Null);
                return;
            }
            let requeue = flag("requeue");
            let keeps = !requeue && (flag("keepStatus") || arg(c, "status") == "review");
            if flag("rollbackAttempt") {
                let attempts = (number(c, "dispatchAttempts") as i64 - 1).max(0);
                set(c, "dispatchAttempts", attempts.into());
            }
            if requeue || (!keeps && flag("keepInTodo")) {
                set(c, "status", "todo".into());
            } else if !keeps {
                set(c, "status", "backlog".into());
            }
            let chip = if requeue { "queued".into() } else if keeps { Value::Null } else { args.get("parkState").cloned().unwrap_or(Value::Null) };
            set(c, "dispatchState", chip);
            set(c, "dispatchError", if keeps { Value::Null } else { args.get("reason").cloned().unwrap_or(Value::Null) });
        })
    }
    fn update(&self, args: Value) -> PortResult<Value> {
        self.note("update", args.clone());
        let patch = args.get("patch").and_then(Value::as_object).cloned().unwrap_or_default();
        self.state().edit(arg(&args, "taskId"), |c| {
            for (key, value) in patch {
                set(c, &key, value);
            }
        })
    }
    fn add_comment(&self, args: Value) -> PortResult<Value> {
        self.note("addComment", args.clone());
        let id = arg(&args, "taskId").to_string();
        Ok(self.state().comment(&id, &args))
    }
    fn set_dispatch_state(&self, args: Value) -> PortResult<Value> {
        self.note("setDispatchState", args.clone());
        self.state().edit(arg(&args, "taskId"), |c| {
            set(c, "dispatchState", args.get("state").cloned().unwrap_or(Value::Null));
            set(c, "dispatchError", args.get("error").cloned().unwrap_or(Value::Null));
        })
    }
    fn set_dispatch_weight(&self, args: Value) -> PortResult<Value> {
        self.note("setDispatchWeight", args.clone());
        self.state().edit(arg(&args, "taskId"), |c| set(c, "dispatchWeight", args.get("weight").cloned().unwrap_or(Value::Null)))
    }
    fn set_model(&self, args: Value) -> PortResult<Value> {
        self.note("setModel", args.clone());
        if let Some(fail) = self.take("setModel").filter(|f| !f.is_null()) {
            return Err(thrown(&fail));
        }
        self.state().edit(arg(&args, "taskId"), |c| set(c, "model", args.get("model").cloned().unwrap_or(Value::Null)))
    }
    fn bind_topic(&self, args: Value) -> PortResult<Value> {
        self.note("bindTopic", args.clone());
        self.state().edit(arg(&args, "taskId"), |c| {
            set(c, "assignedTopicId", args.get("topicId").cloned().unwrap_or(Value::Null));
        })
    }
    fn bump_dispatch_attempt(&self, args: Value) -> PortResult<Option<Value>> {
        self.note("bumpDispatchAttempt", args.clone());
        let mut state = self.state();
        let id = arg(&args, "taskId").to_string();
        let max = args.get("maxAttempts").and_then(Value::as_f64).unwrap_or(0.0);
        let fits = state.cards.get(&id).is_some_and(|c| {
            arg(c, "status") == "in_progress" && !arg(c, "assignedTopicId").is_empty() && number(c, "dispatchAttempts") < max
        });
        if !fits {
            return Ok(None);
        }
        state
            .edit(&id, |c| {
                let attempts = number(c, "dispatchAttempts") as i64 + 1;
                set(c, "dispatchAttempts", attempts.into());
            })
            .map(Some)
    }
    fn claim_interruption(&self, args: Value) -> PortResult<Option<Value>> {
        let id = arg(&args, "taskId").to_string();
        let note = json!({ "author": "system", "content": arg(&args, "note") });
        let mut state = self.state();
        // A slot holds one row, as in the task service.
        let openings: Vec<&str> = match args.get("slot") {
            Some(Value::Array(items)) => items.iter().filter_map(Value::as_str).collect(),
            slot => slot.and_then(Value::as_str).into_iter().collect(),
        };
        if let Some(thread) = state.comments.get_mut(&id) {
            thread.retain(|c| !(arg(c, "author") == "system" && openings.iter().any(|o| arg(c, "content").starts_with(o))));
        }
        Ok(Some(state.comment(&id, &note)))
    }
    fn claim_nudge(&self, args: Value) -> PortResult<String> {
        Ok(arg(&args, "text").to_string())
    }
    fn defer_for_wait(&self, args: Value) -> PortResult<Value> {
        self.note("deferForWait", args.clone());
        let mut state = self.state();
        let minutes = args.get("minutes").and_then(Value::as_f64).unwrap_or(15.0);
        let until = js::iso_time(js::now_ms() + state.clock_offset_ms + (minutes * 60_000.0) as i64);
        state.edit(arg(&args, "taskId"), |c| {
            if arg(c, "status") != "done" {
                set(c, "status", "todo".into());
                set(c, "assignedTopicId", Value::Null);
                set(c, "dispatchState", "waiting".into());
                set(c, "dispatchError", args.get("reason").cloned().unwrap_or(Value::Null));
                set(c, "dispatchDeferredUntil", until.into());
            }
        })
    }
    fn deliver_to_review_by_system(&self, args: Value) -> PortResult<Value> {
        self.note("deliverToReviewBySystem", args.clone());
        self.state().edit(arg(&args, "taskId"), |c| set(c, "status", "review".into()))
    }
    fn note_stranded(&self, args: Value) -> PortResult<Option<Value>> {
        self.claim_interruption(args)
    }
    fn overflow_to_machine(&self, args: Value) -> PortResult<Option<Value>> {
        unless_thrown(self.rule("overflowToMachine", json!([args])).unwrap_or_default())?;
        self.state().edit(arg(&args, "taskId"), |c| set(c, "machineId", args.get("machineId").cloned().unwrap_or(Value::Null))).map(Some)
    }
    fn pending_reopen(&self, args: Value) -> PortResult<Option<Value>> {
        // A test states the rejection still to deliver on the card itself.
        Ok(self.state().cards.get(arg(&args, "taskId")).and_then(|c| c.get("pendingReopen")).filter(|r| !r.is_null()).cloned())
    }
    fn raise_agent_usage(&self, args: Value) -> PortResult<Value> {
        self.note("raiseAgentUsage", args.clone());
        self.state().edit(arg(&args, "taskId"), |_| {})
    }
    fn start_work(&self, task_id: &str, reason: Option<&str>) -> PortResult<Option<Value>> {
        self.note("startWork", json!({ "taskId": task_id, "reason": reason }));
        self.state().clock(task_id, |c, now| {
            set(c, "workSince", now.into());
            if let Some(map) = c.as_object_mut() {
                map.shift_remove("workHeld");
            }
        })
    }
    fn book_work(&self, task_id: &str, went_on: bool) -> PortResult<Option<Value>> {
        self.note("bookWork", json!({ "taskId": task_id, "wentOn": went_on }));
        Ok(None)
    }
    fn hold_work(&self, task_id: &str, reason: &str) -> PortResult<Option<Value>> {
        self.note("holdWork", json!({ "taskId": task_id, "reason": reason }));
        self.state().clock(task_id, |c, now| {
            set(c, "workHeld", json!({ "since": now, "reason": reason }));
            if let Some(map) = c.as_object_mut() {
                map.shift_remove("workSince");
            }
        })
    }
    fn stop_work(&self, task_id: &str, last_alive_at: Option<i64>) -> PortResult<Option<Value>> {
        self.note("stopWork", json!({ "taskId": task_id, "lastAliveAt": last_alive_at }));
        let running = self.get(task_id, None)?.and_then(|d| d.get("task").cloned()).is_some_and(|c| c.get("workSince").is_some() || c.get("workHeld").is_some());
        if !running {
            return Ok(None);
        }
        self.state().clock(task_id, |c, _| {
            if let Some(map) = c.as_object_mut() {
                map.shift_remove("workSince");
                map.shift_remove("workHeld");
            }
        })
    }
    fn work_clock_of(&self, _task_id: &str) -> PortResult<Option<Value>> {
        Ok(None)
    }
    fn stop_forgotten_work(&self, running: &[String]) -> PortResult<Vec<Value>> {
        self.note("stopForgottenWork", json!({ "running": running }));
        Ok(Vec::new())
    }
    fn review_decision(&self, args: Value) -> PortResult<Value> {
        self.note("reviewDecision", args.clone());
        let status = if arg(&args, "decision") == "approve" { "done" } else { "in_progress" };
        self.state().edit(arg(&args, "taskId"), |c| set(c, "status", status.into()))
    }
    fn settle_landed(&self, args: Value) -> PortResult<Option<Value>> {
        // `false`: the store refuses to close this card and returns it as it is.
        let closes = unless_thrown(self.rule("settleLanded", json!([args])).unwrap_or_default())?.as_bool() != Some(false);
        self.state().edit(arg(&args, "taskId"), |c| if closes { set(c, "status", "done".into()) }).map(Some)
    }
    fn mark_interrupted(&self, args: Value) -> PortResult<u32> {
        self.note("markInterrupted", args.clone());
        Ok(args.get("taskIds").and_then(Value::as_array).map_or(0, |ids| ids.len() as u32))
    }
    fn agent_spend(&self) -> PortResult<Value> {
        let spend = self.script("spend");
        if !spend.is_null() {
            return Ok(spend);
        }
        if let Some(spend) = self.rule("agentSpend", json!([])) {
            return unless_thrown(spend);
        }
        Ok(json!({ "cents24h": 0, "centsTotal": 0, "unpricedCostTokens24h": 0, "unpricedCostTokensTotal": 0 }))
    }
    fn agent_tokens_24h(&self) -> PortResult<f64> {
        Ok(self.script("tokens24h").as_f64().unwrap_or(0.0))
    }
    fn quota_points_per_usd(&self) -> Option<f64> {
        self.script("pointsPerUsd").as_f64()
    }
    fn agent_spend_clears_at(&self, cap_cents: f64) -> PortResult<Option<i64>> {
        Ok(self.rule("agentSpendClearsAt", json!([cap_cents])).and_then(|v| v.as_i64()))
    }
    fn get_spend_caps(&self) -> PortResult<Value> {
        let caps = self.script("caps");
        if !caps.is_null() {
            return Ok(caps);
        }
        if let Some(caps) = self.rule("getSpendCaps", json!([])) {
            return unless_thrown(caps);
        }
        Ok(json!({ "perTaskCents": 0, "perDayCents": 0 }))
    }
    fn get_board_settings(&self, _project_id: &str) -> PortResult<Value> {
        Ok(self.state().board_settings.clone())
    }
    fn update_board_settings(&self, _project_id: &str, patch: Value) -> PortResult<Value> {
        let mut state = self.state();
        if let Value::Object(patch) = patch {
            for (key, value) in patch {
                set(&mut state.board_settings, &key, value);
            }
        }
        Ok(state.board_settings.clone())
    }
    fn get_global_auto_dispatch(&self) -> PortResult<bool> {
        Ok(true)
    }
    fn get_global_cap(&self) -> PortResult<Value> {
        Ok(self.state().global_cap.clone())
    }
    fn boards_with_queued_todos(&self) -> PortResult<Vec<String>> {
        let state = self.state();
        let mut boards: Vec<String> = state.cards.values().filter(|c| arg(c, "status") == "todo").map(|c| arg(c, "projectId").to_string()).collect();
        boards.sort();
        boards.dedup();
        Ok(boards)
    }
    fn cards_by_ids(&self, ids: &[String]) -> PortResult<Vec<Value>> {
        let state = self.state();
        Ok(ids.iter().filter_map(|id| state.cards.get(id).cloned()).collect())
    }
    fn queue_cards(&self, ids: &[String]) -> PortResult<Vec<Value>> {
        self.cards_by_ids(ids)
    }
    fn count_on_machine(&self, machine_id: &str) -> PortResult<u32> {
        Ok(self.state().cards.values().filter(|c| arg(c, "machineId") == machine_id).count() as u32)
    }
    fn count_running_on_machine(&self, machine_id: &str, except_task_id: Option<&str>) -> PortResult<u32> {
        let state = self.state();
        let on = |c: &&Value| arg(c, "machineId") == machine_id && arg(c, "status") == "in_progress" && Some(arg(c, "id")) != except_task_id;
        Ok(state.cards.values().filter(on).count() as u32)
    }
    fn resting_on_machine(&self, _machine_id: &str) -> PortResult<Vec<String>> {
        Ok(Vec::new())
    }
    fn framing_mark(&self, task_id: &str) -> PortResult<Option<Value>> {
        // Each reading is taken once, the last one stays.
        let mut state = self.state();
        let list = state.script.get_mut("frames").and_then(|f| f.get_mut(task_id)).and_then(Value::as_array_mut);
        Ok(list.and_then(|l| if l.len() > 1 { Some(l.remove(0)) } else { l.first().cloned() }))
    }
    fn has_heavy_in_flight(&self) -> PortResult<bool> {
        Ok(self.state().cards.values().any(|c| arg(c, "status") == "in_progress" && arg(c, "dispatchWeight") == "heavy"))
    }
    fn agent_barred(&self, task_id: &str) -> PortResult<bool> {
        Ok(self.card(task_id)["agentBarred"] == serde_json::Value::Bool(true))
    }

    fn is_dispatch_blocked(&self, task_id: &str) -> PortResult<bool> {
        let state = self.state();
        Ok(state.cards.get(task_id).is_some_and(|c| state.blocked(c)))
    }
    fn list_blocked_by(&self, task_id: &str) -> PortResult<Vec<Value>> {
        Ok(self.state().cards.values().filter(|c| arg(c, "blockedByTaskId") == task_id).cloned().collect())
    }
    fn live_agents(&self, scope: Option<Option<&str>>) -> PortResult<u32> {
        Ok(self.state().live(scope.flatten()))
    }
    fn memory_waiter_ids(&self) -> PortResult<Vec<String>> {
        Ok(Vec::new())
    }
    fn project_paused(&self, project_id: Option<&str>) -> PortResult<bool> {
        Ok(self.rule("projectPaused", json!([project_id])).and_then(|v| v.as_bool()) == Some(true))
    }
    fn chain_heal(&self, busy: &dyn Fn(&str) -> bool) -> PortResult<Value> {
        // The cards a test asks about, answered as the store would hear it.
        if let Some(Value::Array(ids)) = self.rule("chainAsks", json!([])) {
            let held: Vec<&str> = ids.iter().filter_map(Value::as_str).filter(|id| busy(id)).collect();
            self.rule("chainBusy", json!(held));
        }
        Ok(self.rule("chainHeal", json!([])).unwrap_or(Value::Null))
    }
    fn sweep_machine_waited_out(&self, _eligible: &dyn Fn(&str) -> bool) -> PortResult<Vec<Value>> {
        Ok(Vec::new())
    }
    fn sweep_parked_children(&self, _by: Option<&str>, _eligible: &dyn Fn(&str) -> bool) -> PortResult<Vec<Value>> {
        Ok(Vec::new())
    }
    fn sweep_unowned_backlog(&self) -> PortResult<Vec<Value>> {
        Ok(Vec::new())
    }
    fn sweep_unresolved_project_parked(&self, _resolvable: &dyn Fn(&str) -> bool) -> PortResult<Vec<Value>> {
        Ok(Vec::new())
    }
    fn sweep_waited_out(&self, _eligible: &dyn Fn(&str) -> bool, _busy: &dyn Fn(&str) -> bool) -> PortResult<Vec<Value>> {
        Ok(Vec::new())
    }
}

impl HostPorts for Fake {
    /// A topic named `gone-*` no longer exists.
    fn topic_exists(&self, topic_id: &str) -> Option<bool> {
        topic_id.starts_with("gone-").then_some(false)
    }
    fn has_open_question(&self, session_key: &str) -> bool {
        self.other::<crate::ports_resume::FakeResume>().open_questions.lock().unwrap_or_else(PoisonError::into_inner).contains(session_key)
    }
    fn log(&self, message: &str, error: Option<&str>) {
        let line = match error {
            Some(error) => format!("{message}: {error}"),
            None => message.to_string(),
        };
        self.state().logs.push(line);
    }
    fn broadcast(&self, frame: Value) {
        self.note("broadcast", frame.clone());
        self.state().broadcasts.push(frame);
    }
    fn now_ms(&self) -> i64 {
        js::now_ms() + self.state().clock_offset_ms
    }
    fn grace_ms(&self) -> u64 {
        self.script("graceMs").as_u64().unwrap_or(10)
    }
    fn retry_backoff_ms(&self) -> Option<u64> {
        self.script("retryBackoffMs").as_u64()
    }
    fn resource_block(&self, hold: Value) -> Option<Value> {
        let floor = self.script("floor");
        if !floor.is_null() {
            return Some(floor);
        }
        if let Some(verdict) = self.rule("resourceBlock", json!([hold])) {
            return Some(verdict).filter(|v| !v.is_null());
        }
        self.machine().readings().floor.clone()
    }
    fn own_load(&self) -> Option<Value> {
        self.machine().readings().own_load.clone()
    }
    fn capacity(&self) -> Option<Value> {
        self.machine().readings().capacity.clone()
    }
    fn machine_hot(&self) -> Option<String> {
        self.rule("machineHot", json!([])).and_then(|v| v.as_str().map(str::to_string))
    }
    fn release_place(&self, session_key: &str) {
        self.rule("releasePlace", json!([session_key]));
    }
    fn machine_turns_full(&self) -> Option<String> {
        self.rule("machineTurnsFull", json!([])).and_then(|v| v.as_str().map(str::to_string))
    }
    fn delivery_in_flight(&self, task_id: &str) -> bool {
        self.rule("deliveryInFlight", json!([task_id])).is_some_and(|v| v == Value::Bool(true))
    }
    fn checks_running(&self) -> Option<PortResult<u32>> {
        self.machine().readings().checks_running.map(Ok)
    }
    fn overflow_machines(&self) -> Option<PortResult<Vec<Value>>> {
        if let Some(answer) = self.rule("overflowMachines", json!([])) {
            return Some(unless_thrown(answer).map(|v| v.as_array().cloned().unwrap_or_default()));
        }
        self.machine().readings().machines.clone().map(Ok)
    }
    fn runs_on_another_computer(&self, card: &crate::api::Task) -> bool {
        self.script("farCards").as_array().is_some_and(|ids| ids.iter().any(|id| card["id"] == *id))
    }
    fn node_ports(&self) -> Option<Arc<dyn crate::ports_remote::RemoteNodePorts>> {
        self.machine().readings().node.clone()
    }
    fn resolve_project(&self, _project_id: &str) -> Option<ResolvedProject> {
        if self.machine().readings().unresolved_project {
            return None;
        }
        Some(ResolvedProject { path: "/repo".into(), project_store_id: Some("store".into()) })
    }
    fn create_topic(&self, opts: Value) -> PortResult<CreatedTopic> {
        self.note("createTopic", opts);
        if let Some(fail) = self.take("createTopic").filter(|f| !f.is_null()) {
            return Err(thrown(&fail));
        }
        let mut state = self.state();
        state.topics_created += 1;
        let topic_id = format!("{:08}-topic", state.topics_created);
        let session_key = format!("topic:{:08}", state.topics_created);
        Ok(CreatedTopic { topic_id, session_key })
    }
    fn run_turn(&self, session_key: &str, content: &str, opts: Value) -> PortFuture<PortResult<Option<Value>>> {
        self.note("runTurn", json!([session_key, content, opts]));
        self.state().turns.push((session_key.to_string(), content.to_string()));
        if let Some(turn) = self.take("turns") {
            // What the agent did during the turn is on the card when it ends.
            let id = turn.get("taskId").and_then(Value::as_str).unwrap_or("").to_string();
            if turn["card"].is_object() {
                let _ = self.state().edit(&id, |c| {
                    for (key, value) in turn["card"].as_object().into_iter().flatten() {
                        set(c, key, value.clone());
                    }
                });
            }
            for comment in turn["comments"].as_array().into_iter().flatten() {
                self.state().comment(&id, comment);
            }
            let outcome = match turn.get("throw") {
                Some(fail) => Err(thrown(fail)),
                None => Ok(turn.get("end").cloned()),
            };
            return later(outcome);
        }
        let mut open = self.turns_open.subscribe();
        Box::pin(async move {
            // Resolves at the next `finish_turns`.
            let _ = open.changed().await;
            Ok(Some(json!({ "end": "end_turn" })))
        })
    }
    fn has_worktrees(&self) -> bool {
        !self.scripted("noWorktrees")
    }
    fn delete_worktree(&self, worktree_id: &str) -> Option<PortFuture<PortResult<()>>> {
        self.scripted("deleteWorktree").then(|| {
            self.note("deleteWorktree", json!(worktree_id));
            later(Ok(()))
        })
    }
    fn worktree_has_work(&self, worktree_id: &str) -> Option<PortFuture<PortResult<bool>>> {
        if !self.scripted("worktreeHasWork") {
            return None;
        }
        self.note("worktreeHasWork", json!(worktree_id));
        let value = self.script("worktreeHasWork");
        let outcome = value.as_bool().ok_or_else(|| thrown(&value));
        Some(later(outcome))
    }
    fn worktree_branch(&self, worktree_id: &str) -> Option<String> {
        self.scripted("worktreeBranch").then(|| format!("board/{worktree_id}"))
    }
    fn worktree_setup_result(&self, worktree_id: &str) -> Option<Value> {
        Some(self.answer("setupResult", worktree_id)).filter(|v| !v.is_null())
    }
    fn attempt_stats(&self, worktree_id: &str) -> Option<PortFuture<PortResult<Option<Value>>>> {
        if !self.scripted("attemptStats") {
            return None;
        }
        self.note("attemptStats", json!(worktree_id));
        let value = self.answer("attemptStats", worktree_id);
        let outcome = match value.get("throw") {
            Some(fail) => Err(thrown(fail)),
            None => Ok(Some(value).filter(|v| !v.is_null())),
        };
        Some(later(outcome))
    }
    fn capture_delivery(&self, task_id: &str) -> Option<PortFuture<PortResult<bool>>> {
        if !self.scripted("captureDelivery") {
            return None;
        }
        self.note("captureDelivery", json!(task_id));
        let patch = self.answer("captureDelivery", task_id);
        if let Some(patch) = patch.as_object() {
            let _ = self.state().edit(task_id, |c| {
                for (key, value) in patch {
                    set(c, key, value.clone());
                }
            });
        }
        Some(later(Ok(true)))
    }
    fn live_worktree(&self, task_id: &str) -> Option<PortFuture<PortResult<Option<crate::ports::LiveWorktree>>>> {
        let read = self.answer("liveWorktree", task_id);
        if read.is_null() {
            return None;
        }
        self.note("liveWorktree", json!(task_id));
        let live = crate::ports::LiveWorktree { dirty: read["dirty"].as_bool(), branch: read["branch"].as_str().map(str::to_string) };
        Some(Box::pin(async move { Ok(Some(live)) }))
    }
    fn uncommitted_in_worktree(&self, task_id: &str) -> Option<PortFuture<PortResult<Option<Vec<String>>>>> {
        if !self.scripted("uncommitted") {
            return None;
        }
        self.note("uncommittedInWorktree", json!(task_id));
        let value = self.answer("uncommitted", task_id);
        let files = value.as_array().map(|f| f.iter().filter_map(Value::as_str).map(str::to_string).collect());
        Some(later(Ok(files)))
    }
    fn prepare_preview(&self, task_id: &str) -> Option<PortFuture<PortResult<()>>> {
        self.scripted("preview").then(|| {
            self.note("preparePreview", json!(task_id));
            later(Ok(()))
        })
    }
    fn slim_worktree(&self, task_id: &str) -> Option<PortFuture<PortResult<()>>> {
        self.scripted("preview").then(|| {
            self.note("slimWorktree", json!(task_id));
            later(Ok(()))
        })
    }
    fn get_task_reads(&self, session_key: &str) -> Vec<String> {
        self.answer("taskReads", session_key).as_array().into_iter().flatten().filter_map(|t| t.as_str().map(str::to_string)).collect()
    }
    fn get_last_agent_text(&self, session_key: &str) -> Option<(String, String)> {
        let words = self.answer("lastAgentText", session_key);
        Some((words.get("text")?.as_str()?.to_string(), words.get("id")?.as_str()?.to_string()))
    }
    fn get_session_usage(&self, session_key: &str) -> Option<PortResult<Value>> {
        if !self.scripted("usage") {
            return None;
        }
        // Each reading is taken once, the last one stays.
        let mut state = self.state();
        let list = state.script.get_mut("usage")?.get_mut(session_key)?.as_array_mut()?;
        let next = if list.len() > 1 { list.remove(0) } else { list.first().cloned()? };
        Some(if next.get("throw").is_some() { Err(thrown(&next["throw"])) } else { Ok(next) })
    }
    fn session_activity(&self, session_key: &str) -> Option<Value> {
        Some(self.answer("activity", session_key)).filter(|v| !v.is_null())
    }
    fn agent_workspace(&self, agent_id: &str) -> Option<String> {
        self.answer("agentWorkspace", agent_id).as_str().map(str::to_string)
    }
    fn catch_all_project_path(&self) -> Option<String> {
        self.script("catchAllPath").as_str().map(str::to_string)
    }
    fn catch_all_task_dir(&self, task_id: &str) -> Option<PortResult<String>> {
        self.scripted("catchAllPath").then(|| Ok(format!("/catch/{task_id}")))
    }
    fn pick_auto_model(&self, task: &Value, selection: Option<&str>, options: Value) -> Option<PortFuture<PortResult<Value>>> {
        if !self.scripted("pick") {
            return None;
        }
        self.note("pickAutoModel", json!([task.get("id"), selection, options]));
        let value = self.script("pick");
        let outcome = match value.get("throw") {
            Some(fail) => Err(thrown(fail)),
            None => Ok(value),
        };
        Some(later(outcome))
    }
    fn pinned_model_missing(&self, _provider: &str, model: &str) -> Option<bool> {
        self.answer("pinnedMissing", model).as_bool()
    }
    fn topic_model_selection(&self, topic_id: &str) -> Option<Value> {
        Some(self.answer("topicModels", topic_id)).filter(|v| !v.is_null())
    }
    fn set_topic_routing(&self, topic_id: &str, topics_routing: bool) {
        self.note("setTopicRouting", json!([topic_id, topics_routing]));
    }
    fn resolve_task_provider(&self, model: Option<&str>, _topics_routing: Option<bool>) -> Option<PortResult<String>> {
        if !self.scripted("providers") {
            return None;
        }
        let value = self.answer("providers", model.unwrap_or(""));
        Some(value.as_str().map(str::to_string).ok_or_else(|| thrown(&value)))
    }
    fn engine_model_is_free(&self, engine: &str) -> Option<bool> {
        self.answer("engineFree", engine).as_bool()
    }
    fn is_client_card(&self, task: &Value) -> Option<bool> {
        self.answer("clientCards", task.get("id").and_then(Value::as_str).unwrap_or("")).as_bool()
    }
    fn fallback_order(&self, _task: &Value) -> Option<Vec<String>> {
        self.script("fallbackOrder").as_array().map(|o| o.iter().filter_map(Value::as_str).map(str::to_string).collect())
    }
    fn archive_topic(&self, topic_id: &str) -> PortResult<()> {
        self.note("archiveTopic", json!(topic_id));
        Ok(())
    }
    fn is_session_busy(&self, session_key: &str) -> bool {
        self.answer("busy", session_key).as_bool() == Some(true)
    }
    fn is_active(&self) -> bool {
        !self.scripted("inactive")
    }
    fn delegated_policy_for_task(&self, task_id: &str) -> Option<Value> {
        Some(self.answer("delegated", task_id)).filter(|v| !v.is_null())
    }
    fn record_delegated_phase(&self, input: Value) -> Option<PortResult<Value>> {
        if !self.scripted("delegatedPhase") {
            return None;
        }
        self.note("recordDelegatedPhase", input);
        let value = self.script("delegatedPhase");
        Some(match value.get("throw") {
            Some(fail) => Err(thrown(fail)),
            None => Ok(value),
        })
    }
    fn abort_turn(&self, session_key: &str, cause: Value) -> Option<PortFuture<PortResult<()>>> {
        self.scripted("abortTurn").then(|| {
            self.note("abortTurn", json!([session_key, cause]));
            later(Ok(()))
        })
    }
    fn is_turn_alive(&self, session_key: &str) -> Option<Option<bool>> {
        let data = self.other::<crate::ports_resume::FakeResume>();
        let dead = lock(&data.dead_sessions).contains(session_key);
        dead.then_some(Some(false))
    }
    // A turn that lives outside the server: `FakeResume::live_sessions` survive a restart.
    fn has_live_session(&self, session_key: &str) -> Option<PortFuture<PortResult<bool>>> {
        let data = self.other::<crate::ports_resume::FakeResume>();
        let live = lock(&data.live_sessions).contains(session_key);
        Some(Box::pin(async move { Ok(live) }))
    }
    fn reattach(&self, session_key: &str, _opts: Value) -> Option<PortFuture<PortResult<Option<Value>>>> {
        lock(&self.other::<crate::ports_resume::FakeResume>().reattached).push(session_key.to_string());
        let mut open = self.turns_open.subscribe();
        Some(Box::pin(async move {
            let _ = open.changed().await;
            Ok(Some(json!({ "end": "end_turn" })))
        }))
    }
    fn create_worktree(&self, project_store_id: &str, opts: Value) -> Option<PortFuture<PortResult<String>>> {
        if self.scripted("noWorktrees") {
            return None;
        }
        self.note("createWorktree", json!([project_store_id, opts]));
        if let Some(fail) = self.take("createWorktree").filter(|f| !f.is_null()) {
            let fail = thrown(&fail);
            return Some(later(Err(fail)));
        }
        let mut state = self.state();
        state.worktrees_created += 1;
        let id = format!("wt-{}", state.worktrees_created);
        Some(later(Ok(id)))
    }
    fn budget_sample(&self) -> Option<Value> {
        self.rule("budgetSample", json!([])).filter(|v| !v.is_null())
    }
    fn agent_cost_samples(&self) -> Option<Vec<f64>> {
        let samples = self.rule("agentCostSamples", json!([]))?;
        samples.as_array().map(|a| a.iter().filter_map(Value::as_f64).collect())
    }
    fn human_sessions_live(&self) -> Option<u32> {
        self.rule("humanSessionsLive", json!([]))?.as_u64().map(|n| n as u32)
    }
    fn has_delivery_landed(&self) -> bool {
        self.rule("hasDeliveryLanded", json!([])).and_then(|v| v.as_bool()) == Some(true)
    }
    fn delivery_landed(&self, repo_path: &str, commit: &str, _branch: Option<&str>) -> Option<PortFuture<PortResult<Option<bool>>>> {
        let answer = unless_thrown(self.rule("deliveryLanded", json!([repo_path, commit]))?);
        Some(Box::pin(async move {
            tokio::task::yield_now().await;
            answer.map(|v| v.as_bool())
        }))
    }
    fn main_is_red(&self, repo_path: &str) -> Option<PortFuture<PortResult<bool>>> {
        let answer = self.rule("mainIsRed", json!([repo_path]))?.as_bool()?;
        Some(Self::ready(answer))
    }
    fn reopened_by_main_red(&self, comments: &[Value]) -> bool {
        self.rule("reopenedByMainRed", json!([comments])).and_then(|v| v.as_bool()) == Some(true)
    }
    fn stop_card_processes(&self, card_id: &str) -> Option<PortFuture<PortResult<()>>> {
        self.rule("stopCardProcesses", json!([card_id]))?;
        Some(Self::ready(()))
    }
    fn local_capabilities(&self) -> Option<Value> {
        self.rule("localCapabilities", json!([])).filter(|v| !v.is_null())
    }
    fn mac_bridge_covers(&self, task: &Value, roots: &[String]) -> Option<bool> {
        self.rule("macBridgeCovers", json!([task, roots]))?.as_bool()
    }
    fn cloud_credit(&self) -> Option<bool> {
        self.rule("cloudCredit", json!([]))?.as_bool()
    }
    fn cloud_quota(&self) -> Option<Value> {
        self.rule("cloudQuota", json!([])).filter(|v| !v.is_null())
    }
    fn cloud_paced(&self, task: &Value) -> Option<bool> {
        self.rule("cloudPaced", json!([task]))?.as_bool()
    }
    fn cloud_pace_reason(&self, task: &Value) -> Option<String> {
        self.rule("cloudPaceReason", json!([task]))?.as_str().map(str::to_string)
    }
    fn cloud_refuses_project(&self, project_id: &str) -> Option<Value> {
        self.rule("cloudRefusesProject", json!([project_id])).filter(|v| !v.is_null())
    }
    fn github_origin_of(&self, project_id: &str) -> Option<PortFuture<PortResult<bool>>> {
        let answer = self.rule("githubOriginOf", json!([project_id]))?.as_bool()?;
        Some(Self::ready(answer))
    }
    fn repo_path_of_task(&self, task_id: &str) -> Option<String> {
        self.rule("repoPathOfTask", json!([task_id]))?.as_str().map(str::to_string)
    }
    fn classify_local_files(&self, text: &str, description: Option<&str>) -> Option<PortFuture<PortResult<Option<bool>>>> {
        let answer = self.rule("classifyLocalFiles", json!([text, description]))?;
        if answer.is_null() {
            return None;
        }
        let answer = unless_thrown(answer);
        Some(Box::pin(async move {
            tokio::task::yield_now().await;
            answer.map(|v| v.get("verdict").and_then(Value::as_bool))
        }))
    }
    fn revive_worktree(&self, project_store_id: &str, branch: &str, base_branch: &str) -> Option<PortFuture<PortResult<Value>>> {
        if !self.scripted("revive") {
            return None;
        }
        self.note("reviveWorktree", json!([project_store_id, branch, { "baseBranch": base_branch }]));
        let value = self.script("revive");
        Some(later(match value.get("throw") {
            Some(fail) => Err(thrown(fail)),
            None => Ok(value),
        }))
    }
    fn live_client_turn(&self) -> bool {
        let mut state = self.state();
        state.client_chat_reads += 1;
        state.client_chat
    }
}

impl CorePorts for Fake {
    fn mark_replies_sent(&self, comment_ids: &[String]) -> Vec<String> {
        let held = self.state().held_replies.clone();
        comment_ids.iter().filter(|id| !held.contains(id)).cloned().collect()
    }
    fn replies_held_by_asker(&self, comment_ids: &[String]) -> Vec<String> {
        let held = self.state().held_replies.clone();
        comment_ids.iter().filter(|id| held.contains(id)).cloned().collect()
    }
    fn provider_hold(&self, now_ms: i64, key: Option<&str>) -> Option<Value> {
        let hold = self.state().holds.get(key.unwrap_or("claude")).cloned()?;
        (number(&hold, "untilMs") as i64 > now_ms).then_some(hold)
    }
    fn claude_early_stop(&self, now_ms: i64, at: Option<f64>) -> Option<Value> {
        let (utilization, resets_at_ms) = self.state().window?;
        (utilization >= at.unwrap_or(85.0) && resets_at_ms > now_ms).then(|| json!({ "utilization": utilization, "resetsAtMs": resets_at_ms }))
    }
    fn hold_asks_a_person(&self, hold: &Value, now_ms: i64) -> bool {
        number(hold, "untilMs") as i64 - now_ms > 86_400_000
    }
    fn hold_until_label(&self, until_ms: i64, _now_ms: i64) -> String {
        if let Some(label) = self.answer("labels", &until_ms.to_string()).as_str() {
            return label.to_string();
        }
        js::iso_time(until_ms).get(11..16).unwrap_or("").to_string()
    }
    fn provider_hold_key(&self, provider: &str) -> Option<String> {
        match provider {
            "codex" => Some("codex".into()),
            "topics" | "claude" | "claude-code" | "claude-code-team" | "jcode" => Some("claude".into()),
            _ => None,
        }
    }
    fn provider_hold_label(&self, hold_key: &str) -> String {
        if hold_key == "codex" { "Codex" } else { "Claude" }.into()
    }
    fn effective_topics_routing(&self, task_switch: Option<bool>, _selected: Option<&str>, _scope: &str, _created_at: Option<&str>) -> bool {
        task_switch.unwrap_or(false)
    }
    fn task_model_selection(&self, model: Option<&str>) -> Value {
        if let Some(selection) = self.script("selections").get(model.unwrap_or("")) {
            return selection.clone();
        }
        match model.filter(|m| !m.is_empty() && *m != "auto") {
            Some(model) => match model.split_once(':') {
                Some((provider, model)) => json!({ "provider": provider, "model": model }),
                None => json!({ "provider": null, "model": model }),
            },
            None => json!({ "provider": null, "model": null }),
        }
    }
    fn is_model_unavailable(&self, _message: &str, code: Option<&str>) -> bool {
        code == Some("model_unavailable")
    }
    fn decide_night(&self, input: Value) -> Value {
        if self.scripted("night") {
            return self.script("night");
        }
        if let Some(decision) = self.rule("decideNight", json!([input])) {
            return decision;
        }
        let action = if input.get("enabled").and_then(Value::as_bool) == Some(true) { "dispatch" } else { "off" };
        json!({ "action": action, "reason": null })
    }
    fn deadline_from(&self, from_ms: i64, until_hhmm: &str) -> Option<i64> {
        self.rule("deadlineFrom", json!([from_ms, until_hhmm]))?.as_i64()
    }
    fn publish_block(&self, _machine_id: &str, _project_id: &str, _now_ms: i64) {}
    fn set_held_resume_block(&self, task_id: &str, block: Option<Value>) {
        let mut state = self.state();
        match block {
            Some(block) => state.held_resume_blocks.insert(task_id.to_string(), block),
            None => state.held_resume_blocks.remove(task_id),
        };
    }
}

impl SupportHost for Fake {
    fn user_clock(&self, now_ms: i64) -> (String, String, String) {
        let iso = js::iso_time(now_ms);
        let part = |range| iso.get(range).unwrap_or("").to_string();
        ("UTC".into(), part(0..10), part(11..16))
    }
    fn output_language(&self) -> String {
        "it".into()
    }
    fn language_directive(&self, lang: Option<&str>) -> String {
        format!("language: {}", lang.unwrap_or("it"))
    }
}

impl FreeRules for Fake {
    fn is_free_auto_selection(&self, _value: Option<&str>) -> bool {
        false
    }
    fn is_free_task_model(&self, _value: Option<&str>) -> bool {
        false
    }
    fn count_free_gate_rejections(&self, _comments: &[Value]) -> u32 {
        0
    }
    fn free_route_verdict(&self, _project_id: &str, _board_path: Option<&str>, _text: &str, _description: Option<&str>, _gate_rejections: u32) -> (bool, String) {
        (false, String::new())
    }
    fn task_model_value(&self, provider: &str, model: &str) -> String {
        format!("{provider}:{model}")
    }
    fn resolve_provider(&self, _value: &str) -> Result<(), String> {
        Ok(())
    }
}

impl Pricing for Fake {
    fn has_price(&self, model: &str) -> bool {
        !self.answer("rates", model).is_null()
    }
    fn cost_with_cache(&self, parts: &CostParts) -> f64 {
        // Linear rates per token, as the price list is.
        let rates = self.answer("rates", &parts.model);
        let rate = |key: &str| rates.get(key).and_then(Value::as_f64).unwrap_or(0.0);
        parts.fresh_input_tokens * rate("input")
            + parts.output_tokens * rate("output")
            + parts.cache_creation_tokens * rate("write")
            + parts.cache_creation_1h_tokens * rate("write1h")
            + parts.cache_read_tokens * rate("read")
    }
    fn cost_tokens(&self, billable: f64, cache_read: f64) -> f64 {
        if self.scripted("sentinel") {
            return (billable + 0.1 * cache_read + 0.5).floor();
        }
        billable + cache_read / 10.0
    }
}

impl ResumeGit for Fake {
    fn git<'a>(&'a self, _cwd: &'a str, _args: &'a [&'a str], _timeout_ms: Option<u64>) -> BoxFut<'a, GitOutput> {
        Box::pin(async { GitOutput { code: -1, out: String::new() } })
    }
}

/// Runs `test` on an engine inside a `LocalSet`, as the dedicated thread does.
#[cfg(test)]
pub fn with_engine<F, Fut>(fake: Arc<Fake>, test: F)
where
    F: FnOnce(std::rc::Rc<crate::engine::Engine>, Arc<Fake>) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("runtime");
    tokio::task::LocalSet::new().block_on(&runtime, async move {
        let engine = crate::engine::Engine::new(fake.clone());
        test(engine, fake).await;
    });
}
