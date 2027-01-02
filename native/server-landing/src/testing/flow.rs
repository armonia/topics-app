//! A scripted server for the request flows: a small board in memory and every
//! other door answering from a script, each call written down. `parity/flow.test.ts`
//! holds it to what Bun did in the same world.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::Duration;

use serde_json::{json, Map, Value};
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::{self, Connection};

use crate::api::{LandRunOpts, LandingTicket};
use crate::auto_merge::{AutoLandOptions, AutoMergeResult, BuildOutcome, DeliverySnapshot, RealignOutcome};
use crate::flow::{Flow, FlowOptions, FlowPorts};
use crate::github::node_delivery_meter::{MeterLimits, NodeDeliveryCheckout};
use crate::github::same_red_redelivery::CommitFiles;
use crate::ports::flow::*;
use crate::ports::{Answer, Card, ConflictHost, ConflictPulls, QueueMode, Runner, StepMark, ThreadComment, ThreadRules, Thrown, WorkOnMain};
use super::{LocalRunner, NoPulls};
use crate::records::queue::LandingQueue;

pub const SCHEMA: &str = "
CREATE TABLE tasks (id TEXT PRIMARY KEY, archived INTEGER, claude_task_id TEXT, human_ask_by TEXT, description TEXT, ai_review_reminded_at TEXT, prior_commit TEXT, landing_witnessed INTEGER, ai_review_person_commit TEXT,
  text TEXT, status TEXT, project_id TEXT, auto_merge_intent TEXT, delivery_branch TEXT, delivery_commit TEXT, checks_json TEXT, land_intent_at TEXT, updated_at TEXT);
CREATE TABLE card_step_log (card_id TEXT, step TEXT, owner TEXT, actor TEXT, quote TEXT, at TEXT);
CREATE TABLE card_holds (card_id TEXT PRIMARY KEY, held_by TEXT, quote TEXT, held_at TEXT);
CREATE TABLE card_step_owners (card_id TEXT, step TEXT, owner TEXT, PRIMARY KEY (card_id, step));
CREATE TABLE board_step_owners (project_id TEXT, step TEXT, owner TEXT, updated_at TEXT, PRIMARY KEY (project_id, step));
CREATE TABLE card_review_oks (card_id TEXT PRIMARY KEY, commit_sha TEXT, at TEXT);
CREATE TABLE pending_deliveries (task_id TEXT PRIMARY KEY, pathname TEXT, body_json TEXT, commit_sha TEXT, created_at TEXT, rounds INTEGER NOT NULL DEFAULT 0);
CREATE TABLE scheduled_review_judgments (at INTEGER);
CREATE TABLE scheduled_review_outcomes (task_id TEXT, commit_sha TEXT, outcome TEXT, reason TEXT, at TEXT);
";

fn guard<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Default)]
struct State {
    task: Value,
    comments: Vec<Value>,
    children: Vec<Value>,
    answers: Value,
    used: HashMap<String, usize>,
    calls: Vec<Value>,
}

pub struct World {
    state: Mutex<State>,
    db: Mutex<Connection>,
    later: Mutex<VecDeque<Job>>,
    me: Weak<World>,
}

impl World {
    /// `script`: `task`, `comments`, `children`, `rows` (columns of the card's
    /// row) and `answers` (by name, used in order, the last one for ever).
    pub fn new(script: &Value) -> Result<Arc<Self>, rusqlite::Error> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(SCHEMA)?;
        let id = script["task"]["id"].as_str().unwrap_or("t1");
        db.execute("INSERT INTO tasks (id, archived) VALUES (?, 0)", [id])?;
        for (column, value) in script["rows"].as_object().into_iter().flatten() {
            let value = match value {
                Value::String(s) => rusqlite::types::Value::Text(s.clone()),
                Value::Number(n) => rusqlite::types::Value::Integer(n.as_i64().unwrap_or(0)),
                _ => rusqlite::types::Value::Null,
            };
            db.execute(&format!("UPDATE tasks SET {column} = ? WHERE id = ?"), rusqlite::params![value, id])?;
        }
        let list = |name: &str| script[name].as_array().cloned().unwrap_or_default();
        let state = State {
            task: script["task"].clone(),
            comments: list("comments"),
            children: list("children"),
            answers: script["answers"].clone(),
            ..State::default()
        };
        Ok(Arc::new_cyclic(|me| Self { state: Mutex::new(state), db: Mutex::new(db), later: Mutex::default(), me: me.clone() }))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        guard(&self.state)
    }

    pub fn log_call(&self, call: Value) {
        self.state().calls.push(call);
    }

    /// The next scripted answer of `name`, `Null` when none is written.
    pub fn answer(&self, name: &str) -> Value {
        let mut state = self.state();
        let Some(list) = state.answers.get(name).and_then(Value::as_array).cloned() else { return Value::Null };
        let at = state.used.entry(name.to_owned()).or_insert(0);
        let out = list.get(*at).or_else(|| list.last()).cloned().unwrap_or(Value::Null);
        *at += 1;
        out
    }

    /// The answer, or `Err` when it is `{"throw": message}`.
    pub fn thrown(&self, name: &str) -> Result<Value, String> {
        let out = self.answer(name);
        match out.get("throw").and_then(Value::as_str) {
            Some(message) => Err(message.to_owned()),
            None => Ok(out),
        }
    }

    fn yes(&self, name: &str) -> bool {
        self.answer(name) == Value::Bool(true)
    }

    fn word(&self, name: &str, or: &str) -> String {
        self.answer(name).as_str().unwrap_or(or).to_owned()
    }

    fn do_call(&self, call: Value) -> Result<(), String> {
        let name = call[0].as_str().unwrap_or("").to_owned();
        self.log_call(call);
        self.thrown(&name).map(|_| ())
    }

    pub fn calls(&self) -> Vec<Value> {
        self.state().calls.clone()
    }

    pub fn task(&self) -> Value {
        self.state().task.clone()
    }

    pub fn comments(&self) -> Vec<Value> {
        self.state().comments.clone()
    }

    pub fn set_task(&self, change: impl FnOnce(&mut Value)) {
        change(&mut self.state().task);
    }

    /// Runs what was left for later, until nothing is.
    pub fn run_later(&self) {
        loop {
            let job = guard(&self.later).pop_front();
            let Some(job) = job else { return };
            job();
        }
    }

    pub fn sql(&self, sql: &str) -> Vec<Value> {
        let db = guard(&self.db);
        let read = || -> rusqlite::Result<Vec<Value>> {
            let mut query = db.prepare(sql)?;
            let names: Vec<String> = query.column_names().into_iter().map(str::to_owned).collect();
            let rows = query.query_map([], |row| {
                let mut out = Map::new();
                for (at, name) in names.iter().enumerate() {
                    let value = match row.get_ref(at)? {
                        rusqlite::types::ValueRef::Integer(n) => n.into(),
                        rusqlite::types::ValueRef::Text(t) => String::from_utf8_lossy(t).into(),
                        _ => Value::Null,
                    };
                    out.insert(name.clone(), value);
                }
                Ok(Value::Object(out))
            })?;
            rows.collect()
        };
        read().unwrap_or_default()
    }

    fn mine(&self, task_id: &str) -> bool {
        self.state().task["id"] == task_id
    }

    fn me(&self) -> Arc<World> {
        self.me.upgrade().unwrap_or_else(|| unreachable!("a world is always held by an Arc"))
    }

    fn set(&self, field: &str, value: Value) {
        if let Some(task) = self.state().task.as_object_mut() {
            task.insert(field.to_owned(), value);
        }
    }

    /// The flow wired to this world.
    pub fn flow(self: &Arc<Self>, options: FlowOptions, landings: LandingQueue) -> Arc<Flow> {
        let ports = FlowPorts {
            store: self.clone(),
            cards: self.clone(),
            attempts: self.clone(),
            dispatcher: (self.state().answers["noDispatcher"].is_null()).then(|| self.clone() as Arc<dyn FlowDispatcher>),
            host: self.clone(),
            ci: self.clone(),
            review: self.clone(),
            scheduled: self.clone(),
            thread_rules: self.clone(),
            gate: self.clone(),
            checks: self.clone(),
            router: self.clone(),
            conflicts: self.clone(),
        };
        Flow::new(ports, options, landings)
    }

    /// Options a test can afford to wait for.
    pub fn quick() -> FlowOptions {
        FlowOptions {
            land_wait_cap_ms: 3 * 60 * 60_000,
            auto_land: AutoLandOptions { poll: Duration::from_millis(5), max_wait: Duration::from_millis(20) },
            checks_lanes: 2,
            meter: MeterLimits::default(),
        }
    }
}

impl FlowStore for World {
    fn with(&self, work: &mut dyn FnMut(&Connection)) {
        work(&guard(&self.db));
    }
}

impl FlowCards for World {
    fn get(&self, task_id: &str, _project_id: Option<&str>) -> Option<CardBundle> {
        if !self.mine(task_id) || !self.state().answers["gone"].is_null() {
            return None;
        }
        let state = self.state();
        Some(CardBundle { task: state.task.clone(), comments: state.comments.clone(), children: state.children.clone() })
    }
    fn retract(&self, change: &Retraction<'_>) -> Result<Value, String> {
        self.do_call(json!(["update", change.task_id, change.status, change.status_reason]))?;
        // The bounce cap can refuse the move.
        if !self.yes("refuseMove") {
            self.set("status", change.status.into());
        }
        Ok(self.task())
    }
    fn add_comment(&self, note: &FlowNote<'_>) -> Result<(), String> {
        self.log_call(json!(["comment", note.task_id, note.kind, note.content, note.replaces, note.once]));
        let refused = self.state().answers["commentThrows"].as_str().map(str::to_owned);
        if refused.is_some_and(|part| note.content.contains(&part)) {
            return Err("comment refused".into());
        }
        self.state().comments.push(json!({ "author": note.author, "kind": note.kind.unwrap_or("comment"), "content": note.content, "createdAt": "2026-01-02T00:00:00.000Z" }));
        Ok(())
    }
    fn set_land_intent(&self, task_id: &str, who: Option<&str>) -> Result<(), String> {
        self.do_call(json!(["intent", task_id, who]))?;
        self.set("landIntent", json!(who));
        Ok(())
    }
    fn ask_person(&self, _project_id: &str, task_id: &str, human_ask: &str) -> Result<Value, String> {
        self.do_call(json!(["ask", task_id, human_ask]))?;
        self.set("humanAsk", human_ask.into());
        Ok(self.task())
    }
    fn settle_landed(&self, task_id: &str, reason: &str) -> Result<Option<Value>, String> {
        self.do_call(json!(["settle", task_id, reason]))?;
        let open = self.state().children.iter().any(|c| c["status"] != "done");
        if !open {
            self.set("status", "done".into());
            self.set("landingState", "landed".into());
        }
        Ok(Some(self.task()))
    }
    fn approve(&self, task_id: &str, _project_id: &str, by: &str) -> Result<Value, String> {
        self.do_call(json!(["approve", task_id, by]))?;
        self.set("status", "done".into());
        Ok(self.task())
    }
    fn clear_checks_commit(&self, task_id: &str) -> Result<(), String> {
        self.do_call(json!(["clearChecksCommit", task_id]))?;
        self.set("checksCommit", Value::Null);
        Ok(())
    }
    fn record_checks(&self, record: &ChecksRecord<'_>) -> Result<Value, String> {
        let runs = record.runs.as_ref().map(|rows| rows.iter().map(|r| json!([r["name"], r["ok"], r["tail"]])).collect::<Vec<_>>());
        // The clock is each side's own: only that there is a time counts.
        let mut progress = json!(record.progress);
        for step in progress.get_mut("steps").and_then(Value::as_array_mut).into_iter().flatten() {
            if step.get("since").is_some() {
                step["since"] = json!(true);
            }
        }
        self.do_call(json!(["recordChecks", record.task_id, record.state, record.commit, runs, progress, record.ci]))?;
        self.set("checksState", json!(record.state));
        self.set("checksCommit", json!(record.commit));
        if let Some(rows) = &record.runs {
            self.set("checks", Value::Array(rows.clone()));
        }
        self.set("checksProgress", json!(record.progress));
        Ok(self.task())
    }
    fn board_settings(&self, _project_id: &str) -> Result<BoardSettings, String> {
        let state = self.state();
        if state.answers["noSettings"] == true {
            return Err("no settings".into());
        }
        serde_json::from_value(state.answers.get("settings").cloned().unwrap_or_else(|| json!({}))).map_err(|e| e.to_string())
    }
    fn workflow_rules(&self, _project_id: &str) -> Result<WorkflowRules, String> {
        serde_json::from_value(self.state().answers.get("rules").cloned().unwrap_or_else(|| json!({}))).map_err(|e| e.to_string())
    }
    fn list_review(&self) -> Vec<Value> {
        vec![self.task()]
    }
    fn clear_stale_checks_runs(&self) -> Result<Vec<String>, String> {
        Ok(Vec::new())
    }
    fn mark_review_person(&self, task_id: &str, commit: &str) -> Result<(), String> {
        self.do_call(json!(["reviewPerson", task_id, commit]))?;
        // The real board also leaves the card to a person, and says it to the screens.
        if ConflictHost::mark(self, task_id, StepMark::PersonLook(Some(commit)))? {
            FlowHost::broadcast(self, json!({ "type": "task:updated", "task": self.task() }));
        }
        Ok(())
    }
    fn stamp_review_pass(&self, task_id: &str, _at: &str) -> Result<(), String> {
        self.do_call(json!(["stampPass", task_id]))
    }
}

impl FlowAttempts for World {
    fn list(&self, task_id: &str) -> Result<Vec<Attempt>, String> {
        let all = self.state().answers.get("attempts").cloned().unwrap_or_else(|| json!([]));
        if task_id.is_empty() {
            return Ok(Vec::new());
        }
        serde_json::from_value(all).map_err(|e| e.to_string())
    }
    fn finish(&self, id: &str, state: &str, commit: Option<&str>, error: &str) -> Result<(), String> {
        self.do_call(json!(["finishAttempt", id, state, commit, error]))
    }
}

impl FlowDispatcher for World {
    fn resume(&self, task_id: &str, message: &str) -> Result<(), String> {
        self.do_call(json!(["resume", task_id, message]))
    }
    fn on_enter_todo(&self, _project_id: &str, task_id: &str) {
        self.log_call(json!(["enterTodo", task_id]));
    }
    fn on_leave_todo(&self, task_id: &str) {
        self.log_call(json!(["leaveTodo", task_id]));
    }
    fn on_blocker_done(&self, task_id: &str) {
        self.log_call(json!(["blockerDone", task_id]));
    }
}

fn merge_of(value: Value) -> Answer<AutoMergeResult> {
    serde_json::from_value(value).map_err(|e| Thrown(e.to_string()))
}

impl Merger for World {
    fn try_merge(&self, task_id: &str, title: &str, delivery: &DeliverySnapshot) -> Answer<AutoMergeResult> {
        self.log_call(json!(["tryMerge", task_id, title, delivery.branch, delivery.commit, delivery.no_realign]));
        if let Some(before) = &delivery.before_merge {
            let stop = before(delivery.commit.as_deref())?;
            self.log_call(json!(["beforeMerge", stop]));
        }
        merge_of(self.thrown("merge").map_err(Thrown)?)
    }
    fn build_client(&self, repo: &str) -> Answer<BuildOutcome> {
        self.log_call(json!(["buildClient", repo]));
        let out = self.thrown("build").map_err(Thrown)?;
        Ok(BuildOutcome {
            code: out["code"].as_i64().and_then(|c| i32::try_from(c).ok()).unwrap_or(0),
            stdout: String::new(),
            stderr: out["stderr"].as_str().unwrap_or("").to_owned(),
            artifact: out["artifact"].as_str().map(str::to_owned),
        })
    }
    fn land_repo_path(&self, _task_id: &str) -> Answer<Option<String>> {
        Ok(self.answer("repoPath").as_str().map(str::to_owned))
    }
    fn landed_pull_request_proof(&self, task_id: &str, sha: &str) -> Option<Answer<Option<String>>> {
        self.log_call(json!(["prProof", task_id, sha]));
        Some(self.thrown("prProof").map(|v| v.as_str().map(str::to_owned)).map_err(Thrown))
    }
}

impl FlowHost for World {
    fn auto_merge(&self) -> Option<Arc<dyn Merger>> {
        if self.state().answers["noAutoMerge"] == true {
            return None;
        }
        Some(Arc::new(Same(self.me())))
    }
    fn broadcast(&self, frame: Value) {
        let task = &frame["task"];
        self.log_call(json!(["broadcast", frame["type"], task["status"]]));
    }
    fn broadcast_topic(&self, topic_id: &str, frame: Value) {
        self.log_call(json!(["broadcastTopic", topic_id, frame]));
    }
    fn log(&self, _line: &str) {}
    fn hostname(&self) -> String {
        self.word("hostname", "machine")
    }
    fn spawn(&self, job: Job) {
        job();
    }
    fn after(&self, _delay: Duration, job: Job) {
        guard(&self.later).push_back(job);
    }
    fn sees_streams(&self) -> bool {
        self.state().answers.get("streams").is_some()
    }
    fn has_live_turn(&self, session_key: &str) -> bool {
        self.state().answers["streams"].as_array().is_some_and(|live| live.iter().any(|k| k == session_key))
    }
    fn running_tool_call(&self, _session_key: &str) -> Option<String> {
        self.answer("toolCall").as_str().map(str::to_owned)
    }
    fn kill_agent_tree(&self, session_key: &str) {
        self.log_call(json!(["killTree", session_key]));
    }
    fn abort_turn(&self, session_key: &str, cause: &str) {
        self.log_call(json!(["abortTurn", session_key, cause]));
    }
    fn stop_card_processes(&self, card_id: &str) -> Result<(), String> {
        self.do_call(json!(["stopProcesses", card_id]))
    }
    fn mark_land_pending(&self, task_id: &str) -> Result<(), String> {
        self.do_call(json!(["markPending", task_id]))
    }
    fn teardown_preview(&self, task_id: &str) -> Result<(), String> {
        self.do_call(json!(["teardownPreview", task_id]))
    }
    fn reap_after_land(&self, task_id: &str, outcome: &str) -> Result<(), String> {
        self.do_call(json!(["reap", task_id, outcome]))
    }
    fn sweep_remote_delivery(&self, _project_id: &str, task_id: &str, comment: &str, cwd: &str, landed: Option<&str>) -> Result<(), String> {
        self.do_call(json!(["sweepRemote", task_id, comment, cwd, landed]))
    }
    fn stamp_landing(&self, task_id: &str, verdict: &str) -> Result<(), String> {
        self.do_call(json!(["stampLanding", task_id, verdict]))
    }
    fn confirm_landed_on_main(&self, repo: &str, commit: &str) -> Option<Result<Option<bool>, String>> {
        self.log_call(json!(["confirm", repo, commit]));
        Some(self.thrown("confirm").map(|v| v.as_bool()))
    }
    fn already_landed_proof(&self, repo: &str, task_id: &str, commit: &str) -> Option<Result<Option<String>, String>> {
        self.log_call(json!(["alreadyProof", repo, task_id, commit]));
        Some(self.thrown("alreadyProof").map(|v| v.as_str().map(str::to_owned)))
    }
    fn branch_outside_main(&self, repo: &str, branch: &str, commit: &str) -> Option<OutsideMain> {
        self.log_call(json!(["outside", repo, branch, commit]));
        Some(self.thrown("outside").map_or(OutsideMain::Unknown, |v| v.as_str().map_or(OutsideMain::Nothing, |sha| OutsideMain::Commit(sha.to_owned()))))
    }
    fn work_still_on_main(&self, _repo: &str, _commit: &str) -> Option<WorkOnMain> {
        let said = self.answer("workThere");
        match said.as_bool() {
            Some(there) => Some(if there { WorkOnMain::There } else { WorkOnMain::Gone }),
            None => serde_json::from_value(said).ok(),
        }
    }
    fn delivery_files(&self, _task_id: &str, _commit: &str) -> Option<Result<Option<Vec<String>>, String>> {
        let out = self.answer("files");
        Some(Ok(serde_json::from_value(out).ok()))
    }
    fn delivery_referenced(&self, _task_id: &str, _commit: &str, _files: &[String]) -> Option<Result<Option<Vec<String>>, String>> {
        Some(Ok(Some(Vec::new())))
    }
    fn land_refusal(&self, _task_id: &str) -> Option<String> {
        self.answer("landRefusal").as_str().map(str::to_owned)
    }
    fn live_turns(&self, _inside_land: bool) -> Option<Result<u64, String>> {
        self.answer("liveTurns").as_u64().map(Ok)
    }
    fn sees_checkouts(&self) -> bool {
        self.state().answers["noCheckoutDoor"] != true
    }
    fn task_checkout(&self, _task_id: &str) -> Option<Result<Option<CheckoutRef>, String>> {
        Some(self.thrown("checkout").map(|v| v["cwd"].as_str().map(|cwd| CheckoutRef { cwd: cwd.to_owned(), commit: v["commit"].as_str().map(str::to_owned) })))
    }
    fn own_commit_files(&self, _cwd: &str) -> Result<Option<usize>, String> {
        self.thrown("ownFiles").map(|v| v.as_array().map(Vec::len))
    }
    fn release_after_land(&self, repo: &str, commit: &str) {
        self.log_call(json!(["releaseAfterLand", repo, commit]));
    }
    fn release_main(&self, repo: &str, commit: Option<&str>) -> Result<Release, String> {
        self.log_call(json!(["releaseMain", repo, commit]));
        self.thrown("release").map(|v| match v.as_str() {
            Some("started") => Release::Started,
            Some("already") => Release::Already,
            _ => Release::Off,
        })
    }
    fn push_main_after_land(&self, repo: &str) -> Option<Option<String>> {
        self.log_call(json!(["pushMain", repo]));
        Some(match self.thrown("push") {
            Ok(v) => v.as_str().map(str::to_owned),
            Err(error) => Some(error),
        })
    }
    fn is_server_repo(&self, repo: &str) -> bool {
        self.state().answers["serverRepo"] == repo
    }
    fn queue_mode(&self, _task_id: &str) -> QueueMode {
        serde_json::from_value(self.answer("queue")).unwrap_or(QueueMode::Unknown)
    }
    fn main_red_stop(&self, _project_id: &str) -> Result<Option<String>, String> {
        self.thrown("redStop").map(|v| v.as_str().map(str::to_owned))
    }
    fn sight_ok_hold(&self, _card: Option<&CardBundle>, _task_id: &str, _project_id: &str) -> Result<Option<String>, String> {
        self.thrown("sight").map(|v| v.as_str().map(str::to_owned))
    }
    fn merge_verdict_stands(&self, _task_id: &str, _project_id: &str) -> bool {
        self.thrown("mergeVerdict").is_ok_and(|v| v == Value::Bool(true))
    }
    fn sight_delegated(&self, _task_id: &str, _project_id: &str) -> bool {
        self.yes("delegated")
    }
    fn realign_for_checks(&self, task_id: &str) -> Option<Result<RealignOutcome, String>> {
        if self.state().answers.get("realign").is_none() {
            return None;
        }
        self.log_call(json!(["realign", task_id]));
        let text = |v: &Value, f: &str| v[f].as_str().map(str::to_owned);
        Some(self.thrown("realign").map(|v| {
            if v["ok"] == true {
                RealignOutcome::Done { note: text(&v, "note"), commit: text(&v, "commit") }
            } else {
                RealignOutcome::Blocked { reason: text(&v, "reason").unwrap_or_default(), files: None, unmeasured: v["unmeasured"] == true, kept: v["kept"] == true }
            }
        }))
    }
    fn commits_since(&self, _cwd: &str, _since: &str) -> Option<Vec<CommitFiles>> {
        serde_json::from_value(self.answer("commitsSince")).ok()
    }
    fn can_node_checkout(&self) -> bool {
        self.yes("nodeCheckout")
    }
    fn node_checkout(&self, _task_id: &str) -> Result<Option<Arc<dyn NodeDeliveryCheckout>>, String> {
        Ok(Some(Arc::new(Lent)))
    }
    fn integration_repo(&self, _task_id: &str) -> Option<String> {
        self.answer("integrationRepo").as_str().map(str::to_owned)
    }
    fn capture_delivery(&self, task_id: &str) -> Result<(), String> {
        self.do_call(json!(["capture", task_id]))
    }
}

/// A checkout of a node delivery: the folder of the tests, always there.
struct Lent;

impl NodeDeliveryCheckout for Lent {
    fn cwd(&self) -> String {
        std::env::temp_dir().to_string_lossy().into_owned()
    }
    fn head(&self) -> Option<String> {
        None
    }
    fn reattach(&self, _commit: &str) -> Option<bool> {
        None
    }
    fn release(&self) {}
}

/// `auto_merge` hands out the merger as its own object: the same world.
struct Same(Arc<World>);

impl Merger for Same {
    fn try_merge(&self, task_id: &str, title: &str, delivery: &DeliverySnapshot) -> Answer<AutoMergeResult> {
        Merger::try_merge(self.0.as_ref(), task_id, title, delivery)
    }
    fn build_client(&self, repo: &str) -> Answer<BuildOutcome> {
        Merger::build_client(self.0.as_ref(), repo)
    }
    fn land_repo_path(&self, task_id: &str) -> Answer<Option<String>> {
        Merger::land_repo_path(self.0.as_ref(), task_id)
    }
    fn landed_pull_request_proof(&self, task_id: &str, sha: &str) -> Option<Answer<Option<String>>> {
        Merger::landed_pull_request_proof(self.0.as_ref(), task_id, sha)
    }
}

impl FlowCiPhase for World {
    fn land_then_measure(&self, _project_id: &str, _task_id: &str, _opts: &LandRunOpts) -> Option<LandingTicket> {
        None
    }
    fn enter(&self, _project_id: &str, task_id: &str, forced: bool, automatic: bool) -> bool {
        let taken = self.yes("ciEnter");
        if taken {
            self.log_call(json!(["ciEnter", task_id, forced, automatic]));
        }
        taken
    }
    fn pending(&self, _project_id: &str) -> Vec<String> {
        serde_json::from_value(self.answer("ciPending")).unwrap_or_default()
    }
    fn board_mode(&self, _project_id: &str) -> String {
        self.state().answers["boardMode"].as_str().unwrap_or("off").to_owned()
    }
    fn bounce_red(&self, _project_id: &str, task_id: &str) -> Result<bool, String> {
        self.log_call(json!(["bounceRed", task_id]));
        Ok(self.yes("bounced"))
    }
    fn after_delivery(&self, _project_id: &str, task_id: &str) -> Result<(), String> {
        self.do_call(json!(["afterDelivery", task_id]))
    }
    fn landed_on_main(&self, card: &Card) -> bool {
        card.text("landingState") == Some("landed") && self.sql("SELECT landing_witnessed AS w FROM tasks").first().is_some_and(|r| r["w"] == 1)
    }
    fn bounce_with_reason(&self, _project_id: &str, task_id: &str, reason: &str, as_what: &str) -> bool {
        self.log_call(json!(["bounce", task_id, reason, as_what]));
        true
    }
    fn return_to_ci_phase(&self, _project_id: &str, task_id: &str) {
        self.log_call(json!(["returnToCi", task_id]));
    }
    fn return_or_land(&self, _project_id: &str, task_id: &str) -> Result<CiReturn, String> {
        self.log_call(json!(["returnOrLand", task_id]));
        Ok(match self.word("returnOrLand", "no").as_str() {
            "taken" => CiReturn::Taken,
            "land" => CiReturn::Land,
            _ => CiReturn::No,
        })
    }
    fn red_comment_of(&self, _task_id: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
    fn sweep_after_land(&self) {
        self.log_call(json!(["sweepAfterLand"]));
    }
}

impl FlowReview for World {
    fn unmeasured_in_review(&self, _card: &Value) -> bool {
        self.yes("unmeasured")
    }
    fn remeasure_in_review(&self, card: &Value) {
        self.log_call(json!(["remeasure", card["id"]]));
    }
    fn is_measuring(&self, _task_id: &str) -> bool {
        self.yes("measuring")
    }
    fn has_free_slot(&self) -> bool {
        self.yes("freeSlot")
    }
    fn probe_conflict(&self, _card: &Value) -> bool {
        self.yes("conflictProbe")
    }
    fn order_for_sweep(&self, rows: Vec<Value>) -> Vec<Value> {
        rows
    }
    fn ask_ci_to_run_again(&self, card: &Value) {
        self.log_call(json!(["ciRerun", card["id"]]));
    }
    /// `ciVerdictMissing`: `unknown` with a CI row that measured nothing.
    fn ci_verdict_missing(&self, card: &Value) -> bool {
        card["checksState"] == "unknown"
            && card["checks"].as_array().is_some_and(|rows| rows.iter().any(|r| r["cmd"].as_str().is_some_and(|c| c.starts_with("github-ci:")) && r["notMeasured"] == true))
    }
    fn is_agent_working(&self, dispatch_state: Option<&str>) -> bool {
        matches!(dispatch_state, Some("queued" | "starting" | "working"))
    }
    fn memory_brake_holds(&self) -> bool {
        self.yes("memoryBrake")
    }
    fn note_stale_checks(&self, task_id: &str, _checks_commit: Option<&str>, _delivery_commit: &str) {
        self.log_call(json!(["staleChecks", task_id]));
    }
    fn open_question(&self, human_ask: Option<&str>, _last_agent: Option<&str>) -> Option<String> {
        human_ask.map(str::to_owned)
    }
    fn ask_is_agents_own(&self, _human_ask: Option<&str>, by: Option<&str>) -> bool {
        by == Some("agent")
    }
    fn classify_ask(&self, _question: &str, _class: Option<&str>) -> String {
        self.word("askClass", "person")
    }
    fn technical_ask_note(&self, question: &str) -> String {
        format!("note: {question}")
    }
}

impl FlowScheduled for World {
    fn due(&self, _card: &ScheduledCard, _now_ms: i64, _minutes: i64, _immediate: bool, _no_delivery: bool) -> bool {
        self.yes("due")
    }
    fn review(&self, card: &ScheduledCard, doors: &dyn ScheduledDoors) -> Result<String, String> {
        self.log_call(json!(["review", card.id, card.sent_back_on_commit, card.judged_commit, card.board_has_bar]));
        for door in serde_json::from_value::<Vec<String>>(self.answer("doors")).unwrap_or_default() {
            // `clear` is only ever asked for a card with a delivery.
            if door == "clear" && card.delivery_commit.is_none() {
                continue;
            }
            let out = match door.as_str() {
                "close" => json!(doors.close("proof")),
                "closeWithProof" => json!(doors.close_with_proof("proof")),
                "sense" => doors.sense(&[], None)?,
                "onMain" => json!(format!("{:?}", doors.on_main()?)),
                "outsideMain" => json!(format!("{:?}", doors.outside_main())),
                "land" => json!(doors.land()?),
                "clear" => {
                    doors.clear("ok");
                    Value::Null
                }
                _ => Value::Null,
            };
            self.log_call(json!(["door", door, out]));
        }
        self.thrown("outcome").map(|v| v.as_str().unwrap_or("skipped").to_owned())
    }
    fn in_ci_phase(&self, card: &Value) -> bool {
        card["landIntent"].is_string() || card["stage"] == "ci"
    }
    fn inspect(&self, _repo: &str, _task_id: &str, _commit: &str, _files: &[String], _unit_ran_in_ci: bool) -> Result<Value, String> {
        Ok(self.answer("inspect"))
    }
    fn false_main_claims(&self, _repo: &str, _thread: &[Value]) -> Result<Option<Vec<String>>, String> {
        Ok(None)
    }
    fn earlier_send_back(&self, thread: &[Value], marker: &str, _repo: &str, _branch: &str) -> Option<String> {
        thread.iter().filter_map(|c| c["content"].as_str()?.split_once(marker)).next_back().map(|(_, rest)| rest.strip_prefix(':').map_or(rest, str::trim_start).split('\n').next().unwrap_or("").to_string())
    }
    fn on_main(&self, _repo: &str, _commit: &str) -> Result<Option<bool>, String> {
        Ok(self.answer("onMain").as_bool())
    }
    fn delivery_diff(&self, _repo: &str, _commit: &str) -> Option<String> {
        self.answer("diff").as_str().map(str::to_owned)
    }
    fn split_diff(&self, _diff: &str) -> Option<Vec<String>> {
        serde_json::from_value(self.answer("pieces")).ok()
    }
    fn diff_is_clipped(&self, _diff: &str) -> bool {
        self.yes("clipped")
    }
    fn run_sense(&self, _ask: &SenseAsk<'_>) -> Result<Value, String> {
        self.thrown("sense")
    }
    fn thread_lines(&self, _thread: &[Value]) -> Value {
        json!([])
    }
    fn thread_as_text(&self, _thread: &[Value]) -> String {
        String::new()
    }
}

/// The conflict step over the world: no repository unless `integrationRepo` names one.
impl ConflictHost for World {
    fn runner(&self) -> &dyn Runner {
        &LocalRunner
    }
    fn conflicted_files(&self, stdout: &str) -> Vec<String> {
        stdout.lines().skip(1).take_while(|l| !l.is_empty()).map(str::to_owned).collect()
    }
    fn realign_dir(&self) -> Result<String, String> {
        Err("no folder for a realign".into())
    }
    fn regenerate_manifest(&self, _cwd: &str) -> bool {
        false
    }
    fn switch_branch(&self, _task_id: &str, _branch: &str) -> Result<bool, String> {
        Ok(false)
    }
    fn on_node(&self, _card: &Value) -> bool {
        false
    }
    fn set_delivery_branch(&self, _task_id: &str, _branch: &str) -> Result<(), String> {
        Ok(())
    }
    fn mark(&self, task_id: &str, mark: StepMark<'_>) -> Result<bool, String> {
        let (step, quote, owner) = match mark {
            StepMark::Log { step, quote, owner } => (step, Some(quote), owner),
            StepMark::ConflictForPerson(commit) => ("conflict_waiting", commit, Some("person")),
            StepMark::PersonLook(commit) => ("person_look", commit, Some("person")),
            StepMark::ConflictByAi => ("conflict_by_ai", None, Some("ai_ask")),
            StepMark::ReviewOk(commit) => ("review_ok", Some(commit), None),
        };
        let done = guard(&self.db).execute("INSERT INTO card_step_log VALUES (?, ?, ?, 'system', ?, ?)", rusqlite::params![task_id, step, owner, quote, iso_time(now_ms())]);
        done.map(|n| n > 0).map_err(|e| e.to_string())
    }
    fn pulls(&self) -> Result<Box<dyn ConflictPulls + '_>, String> {
        Ok(Box::new(NoPulls))
    }
    fn red_rounds_spent(&self, _comments: &[Value]) -> bool {
        self.yes("redRoundsSpent")
    }
}

impl ThreadRules for World {
    fn ask_needs_person(&self, text: &str, _class: Option<&str>) -> bool {
        !text.trim().is_empty()
    }
    fn agent_asks(&self, _thread: &[ThreadComment]) -> bool {
        false
    }
    fn held_by_bounce_cap(&self, description: Option<&str>) -> bool {
        description.is_some_and(|d| d.contains("BOUNCE-CAP"))
    }
    fn waits_on_owner(&self, description: Option<&str>) -> bool {
        description.is_some_and(|d| d.contains("WAITS-OWNER"))
    }
    fn closes_alone(&self, labels: &[String], checks_state: Option<&str>) -> bool {
        checks_state == Some("pass") && labels.iter().any(|l| l == "invisibile") // allow-italian: the label of the board
    }
    fn is_ci_evidence(&self, cmd: &str) -> bool {
        cmd.starts_with("github-ci:")
    }
    fn is_thread_speech(&self, comment: &ThreadComment) -> bool {
        comment.kind.as_deref().unwrap_or("comment") == "comment"
    }
    fn is_person_speech(&self, comment: &ThreadComment) -> bool {
        self.is_thread_speech(comment) && comment.author.as_deref() == Some("user")
    }
    fn author_kind(&self, author: Option<&str>) -> String {
        match author {
            Some("system") => "system",
            Some("user") => "user",
            _ => "agent",
        }
        .into()
    }
}

impl FlowGate for World {
    fn forget(&self, task_id: &str) {
        self.log_call(json!(["gateForget", task_id]));
    }
    fn is_running(&self, _task_id: &str) -> bool {
        self.yes("gateRunning")
    }
    fn has_verdict_for(&self, _task_id: &str, _commit: Option<&str>) -> bool {
        self.yes("gateVerdict")
    }
    /// Runs at once, on the caller.
    fn leg(&self, task_id: &str, commit: Option<&str>, _leg_ms: u64, run: GateRun) -> ChecksLeg {
        self.log_call(json!(["leg", task_id, commit]));
        if self.yes("legPending") {
            return ChecksLeg::Pending;
        }
        match run(&Seat(self.me())) {
            Ok(verdict) => ChecksLeg::Verdict(verdict),
            Err(interrupt) => ChecksLeg::Interrupted(Some(interrupt)),
        }
    }
    fn running_count(&self) -> usize {
        self.answer("running").as_u64().and_then(|n| usize::try_from(n).ok()).unwrap_or(0)
    }
    fn cancel(&self, task_id: &str) -> bool {
        self.log_call(json!(["gateCancel", task_id]));
        true
    }
}

struct Seat(Arc<World>);

impl Lane for Seat {
    fn release(&self) {
        self.0.log_call(json!(["laneRelease"]));
    }
    fn interrupted(&self) -> Option<Interrupt> {
        self.0.yes("aborted").then_some(Interrupt::Cancelled)
    }
}

/// A row of a batch: green unless `red` names its command.
fn row_for(check: &ReviewCheck, red: &[String]) -> CheckRun {
    let ok = !red.contains(&check.cmd);
    CheckRun { name: check.name.clone(), cmd: check.cmd.clone(), ok, code: Some(i64::from(!ok)), tail: if ok { "ok".into() } else { "(fail) x".into() }, ..CheckRun::default() }
}

impl FlowChecks for World {
    fn stopping(&self) -> bool {
        self.yes("stopping")
    }
    fn own_checks(&self, _cwd: &str) -> Vec<ReviewCheck> {
        serde_json::from_value(self.answer("ownChecks")).unwrap_or_default()
    }
    fn has_touched_tests(&self, _cwd: &str) -> bool {
        self.yes("touched")
    }
    fn is_mac_only_diff(&self, _cwd: &str) -> bool {
        self.yes("macOnly")
    }
    fn run(&self, batch: &LocalRun<'_>, _lane: &dyn Lane, news: &mut dyn FnMut(usize, CheckNews)) -> Result<Vec<CheckRun>, Interrupt> {
        self.log_call(json!(["run", batch.checks.iter().map(|c| c.cmd.as_str()).collect::<Vec<_>>(), batch.commit]));
        if self.yes("runSwaps") {
            return Err(Interrupt::Swap);
        }
        let red: Vec<String> = serde_json::from_value(self.answer("red")).unwrap_or_default();
        Ok(batch
            .checks
            .iter()
            .enumerate()
            .map(|(i, c)| {
                news(i, CheckNews::Doing("running"));
                news(i, CheckNews::Doing("queued"));
                let row = row_for(c, &red);
                news(i, CheckNews::Over(row.clone()));
                row
            })
            .collect())
    }
    fn swap_interrupted(&self, _task_id: &str, _commit: Option<&str>) -> bool {
        self.yes("swapInterrupted")
    }
    fn interruption_count(&self, _task_id: &str, _commit: Option<&str>) -> usize {
        self.answer("interruptions").as_u64().and_then(|n| usize::try_from(n).ok()).unwrap_or(0)
    }
    fn forget_delivery(&self, task_id: &str) {
        self.log_call(json!(["brakesForget", task_id]));
    }
    fn verdict_of(&self, runs: &[CheckRun], expected: usize) -> String {
        if runs.len() == expected && runs.iter().all(|r| r.ok) {
            "pass".into()
        } else if runs.iter().any(|r| !r.ok && !r.not_measured && !r.timed_out) {
            "fail".into()
        } else {
            "unknown".into()
        }
    }
    fn queue_skips_realign(&self, mode: QueueMode) -> bool {
        mode == QueueMode::On
    }
    fn delegated_to_queue(&self, _runs: &[CheckRun], _expected: usize, _mode: QueueMode) -> bool {
        self.yes("delegate")
    }
    fn format_comment(&self, runs: &[CheckRun], commit: Option<&str>) -> String {
        format!("comment {} {}", commit.unwrap_or("-"), runs.iter().map(|r| format!("{}:{}", r.cmd, r.ok)).collect::<Vec<_>>().join(","))
    }
    fn format_thread_summary(&self, runs: &[CheckRun], _commit: Option<&str>) -> String {
        format!("summary {}", runs.iter().map(|r| format!("{}:{}", r.cmd, r.ok)).collect::<Vec<_>>().join(","))
    }
    fn format_wait(&self, progress: Option<&Progress>, total: usize, _checks: &[ReviewCheck], _elapsed_ms: i64) -> String {
        format!("wait {:?}/{total}", progress.map(|p| p.done))
    }
    fn supersede_earlier_rounds(&self, _cwd: &str, task_id: &str) {
        self.log_call(json!(["supersede", task_id]));
    }
    fn ci_not_measured(&self, check: &ReviewCheck, reason: &str, transient: bool) -> CheckRun {
        CheckRun { name: check.name.clone(), cmd: check.cmd.clone(), code: Some(97), tail: reason.to_owned(), not_measured: true, transient, ..CheckRun::default() }
    }
    fn ci_remeasurable(&self, rows: &[CheckRun]) -> bool {
        rows.iter().any(|r| r.transient) && rows.iter().all(|r| r.ok || r.not_measured)
    }
    fn ci_row_of_this_head(&self, row: CheckRun, _check: &ReviewCheck, _commit: &str) -> CheckRun {
        row
    }
    fn ci_evidence(&self, ask: &CiAsk<'_>, _lane: &dyn Lane, on_wait: &mut dyn FnMut(CiLinks)) -> Option<Result<Vec<CheckRun>, CiFailure>> {
        let answer = self.answer("ci");
        if answer.is_null() {
            return None;
        }
        self.log_call(json!(["ciEvidence", ask.sha]));
        on_wait(CiLinks { pr_url: "pr".into(), run_url: None });
        if let Some(error) = answer["throw"].as_str() {
            return Some(Err(CiFailure::Error(error.to_owned())));
        }
        Some(Ok(ask
            .checks
            .iter()
            .map(|c| match answer.as_str() {
                Some("green") => row_for(c, &[]),
                Some("red") => row_for(c, std::slice::from_ref(&c.cmd)),
                Some("cancelled") => self.ci_not_measured(c, "NOT MEASURED: the latest CI run for this commit was cancelled or superseded\nPR: https://github.com/o/r/pull/1\nrun: https://github.com/o/r/actions/runs/2", false),
                Some("conflict") => self.ci_not_measured(c, "NOT MEASURED: the pull request conflicts with main, so no CI run starts\nPR: https://github.com/o/r/pull/1", false),
                _ => self.ci_not_measured(c, "deadline", true),
            })
            .collect()))
    }
    fn attach_card_evidence(&self, task_id: &str, sha: &str, _cwd: &str) {
        self.log_call(json!(["attachEvidence", task_id, sha]));
    }
    fn gate_free_delivery(&self, _task_id: &str, _project_id: &str, _cwd: &str, _runs: &mut Vec<CheckRun>) -> Option<bool> {
        self.answer("freeGate").as_bool()
    }
}

impl FlowRouter for World {
    fn patch(&self, _task_id: &str, pathname: &str, body: &Value, headers: &[(&str, String)]) -> Result<Option<u16>, String> {
        self.log_call(json!(["patch", pathname, body, headers.iter().map(|(n, _)| *n).collect::<Vec<_>>()]));
        Ok(Some(200))
    }
    fn session_token(&self, session: &str) -> String {
        format!("token-of-{session}")
    }
}
