//! `RemoteNodeHost` on the engine side: the dispatcher's own functions, its
//! store and its in-flight slots, as the remote node lane asks for them.

use std::rc::{Rc, Weak};
use std::sync::Arc;

use serde_json::{json, Value};

use crate::api::{Run, Wait};
use crate::engine::{current_engine, Engine};
use crate::ports::{PortError, PortFuture, PortResult, Ports, WorkRefAnswer};
use crate::ports_helpers::{BoxFut, EmptyRunHost};
use crate::ports_remote::{Bridge, RemoteNodeHost, RemoteNodePorts};
use crate::remote::RemoteNodeLane;
use crate::support::dispatcher_log_line;
use crate::types::{text, RunSlot, TaskExt};

impl Engine {
    /// `ctx.runs.remote`.
    pub fn remote_lane(self: &Rc<Self>) -> Rc<RemoteNodeLane> {
        self.remote
            .get_or_init(|| RemoteNodeLane::new(Rc::new(EngineHost { engine: Rc::downgrade(self), ports: self.ports.clone() })))
            .clone()
    }

    pub fn node_runs_on(self: &Rc<Self>, machine_id: &str) -> Vec<Run> {
        self.remote_lane().runs_on(machine_id).into_iter().map(|r| Run { task_id: r.task_id, session_key: r.session_key }).collect()
    }

    pub fn node_run_doing(self: &Rc<Self>, task_id: &str) -> Option<Value> {
        self.remote_lane().run_doing(task_id)
    }

    pub fn node_launches_in_flight(self: &Rc<Self>) -> Vec<Run> {
        self.remote_lane().launches_in_flight().into_iter().map(|r| Run { task_id: r.task_id, session_key: r.session_key }).collect()
    }

    pub async fn park_node_run(self: &Rc<Self>, task_id: &str, note: &str) -> Option<bool> {
        let lane = self.remote_lane();
        lane.park_run(task_id, note).await
    }
}

struct EngineHost {
    /// Weak: the engine holds the lane, which holds this.
    engine: Weak<Engine>,
    ports: Arc<dyn Ports>,
}

/// `deps.node` absent: every question answers nothing; `has_client` guards the calls.
fn no_node() -> Arc<dyn RemoteNodePorts> {
    Arc::new(Bridge::new(|_, _| json!({ "absent": true, "err": { "message": "no node client" } })))
}

fn slot_json(slot: &RunSlot) -> Value {
    json!({ "runId": slot.run_id, "sessionKey": slot.session_key, "node": slot.node })
}

fn gone() -> PortError {
    PortError::new("dispatcher stopped")
}

impl EngineHost {
    fn with<T>(&self, f: impl FnOnce(&Rc<Engine>) -> T) -> Option<T> {
        self.engine.upgrade().map(|engine| f(&engine))
    }
}

impl RemoteNodeHost for EngineHost {
    fn has_client(&self) -> bool {
        self.ports.node_ports().is_some()
    }
    fn now_ms(&self) -> i64 {
        self.ports.now_ms()
    }
    fn wall_ms(&self) -> i64 {
        self.ports.now_ms()
    }
    fn log(&self, message: &str, error: Option<&str>) {
        self.ports.log(&dispatcher_log_line(message), error);
    }
    fn emit(&self, task: &Value) {
        self.with(|e| e.emit(task));
    }
    fn broadcast(&self, message: &Value) {
        self.ports.broadcast(message.clone());
    }
    fn release_and_emit(&self, args: &Value) -> PortResult<Value> {
        self.with(|e| e.release_and_emit(args.clone(), true)).unwrap_or_else(|| Err(gone()))
    }
    fn defer_wait(&self, task_id: &str, reason: &str, minutes: Option<i64>, source: &str) -> PortResult<Value> {
        let wait = Wait { reason: reason.to_string(), minutes: minutes.map(|m| m as f64), by_machine: source == "machine", mail: None, until_task_id: None };
        self.with(|e| e.defer_wait(task_id, wait)).unwrap_or_else(|| Err(gone()))
    }
    fn delegated_policy_for_task(&self, task_id: &str) -> Option<Value> {
        self.ports.delegated_policy_for_task(task_id)
    }
    fn record_delegated_phase(&self, input: &Value) -> PortResult<Value> {
        self.ports.record_delegated_phase(input.clone()).unwrap_or(Ok(Value::Null))
    }
    fn capabilities_of(&self, machine_id: &str) -> Option<Value> {
        let machines = self.ports.overflow_machines()?.ok()?;
        let machine = machines.iter().find(|m| m.get("id").and_then(Value::as_str) == Some(machine_id))?;
        machine.get("capabilities").filter(|c| !c.is_null()).cloned()
    }
    fn block_publish(&self, machine_id: &str, project_id: &str) {
        self.ports.publish_block(machine_id, project_id, self.ports.now_ms());
    }
    fn seat_elsewhere(&self, task: &Value, skip: &[String]) -> Option<bool> {
        // No board row: the card's own model.
        let settings = self.ports.get_board_settings(task.project_id()).unwrap_or_else(|_| json!({}));
        self.with(|e| e.seat_for_card(task, &settings, skip))
    }
    fn machine_fits_elsewhere(&self, task: &Value, skip: &[String]) -> Option<bool> {
        self.with(|e| e.machine_fits_elsewhere(task, skip))
    }
    fn picture_machine_exists(&self, task: &Value, skip: &[String]) -> Option<bool> {
        self.with(|e| e.picture_machine_exists(task, skip))
    }
    fn has_media_save(&self) -> bool {
        self.ports.has_media_save()
    }
    fn save_node_media(&self, task_id: &str, comment_id: &str, node_path: &str, bytes: &[u8]) -> Option<String> {
        self.ports.save_node_media(task_id, comment_id, node_path, bytes)
    }
    fn has_work_ref_check(&self) -> bool {
        self.ports.has_work_ref_check()
    }
    fn work_ref_before_review(&self, task_id: &str, branch: &str) -> PortFuture<PortResult<Option<WorkRefAnswer>>> {
        self.ports.work_ref_before_review(task_id, branch).unwrap_or_else(|| Box::pin(async { Ok(None) }))
    }
    fn capture_delivery(&self, task_id: &str) -> Option<PortFuture<PortResult<Value>>> {
        let capture = self.ports.capture_delivery(task_id)?;
        Some(Box::pin(async move { capture.await.map(Value::Bool) }))
    }
    fn measure_delivery(&self, task_id: &str) -> Option<PortFuture<PortResult<Value>>> {
        let measure = self.ports.measure_delivery(task_id)?;
        Some(Box::pin(async move { measure.await.map(|()| Value::Null) }))
    }
    fn prove_delivery(&self, task_id: &str, branch: &str) -> Option<PortFuture<PortResult<Option<String>>>> {
        self.ports.prove_delivery(task_id, branch)
    }
    fn has_publish_delivery(&self) -> bool {
        self.ports.has_publish_delivery()
    }
    fn publish_delivery(&self, task_id: &str) -> Option<PortFuture<PortResult<Option<String>>>> {
        self.ports.publish_delivery(task_id)
    }
    fn has_measure_red(&self) -> bool {
        self.ports.has_measure_red()
    }
    fn measure_ceiling_ms(&self) -> Option<i64> {
        self.ports.measure_ceiling_ms()
    }

    fn get_task(&self, task_id: &str) -> Option<Value> {
        self.ports.get(task_id, None).ok().flatten()
    }
    fn card_alone(&self, task_id: &str) -> Option<Value> {
        self.ports.card(task_id).ok().flatten()
    }
    fn node_run_of(&self, task_id: &str) -> Option<String> {
        self.ports.node_run_of(task_id)
    }
    fn start_work(&self, task_id: &str) -> PortResult<Option<Value>> {
        self.ports.start_work(task_id, None)
    }
    fn book_work(&self, task_id: &str, went_on: bool) -> PortResult<Option<Value>> {
        self.ports.book_work(task_id, went_on)
    }
    fn stop_work(&self, task_id: &str, last_alive_at: Option<i64>) -> PortResult<Option<Value>> {
        self.ports.stop_work(task_id, last_alive_at)
    }
    fn set_node_run(&self, task_id: &str, run_id: Option<&str>, briefed_at: Option<&str>) -> PortResult<()> {
        self.ports.set_node_run(task_id, run_id, briefed_at)
    }
    fn node_run_briefed_at(&self, task_id: &str) -> Option<String> {
        self.ports.node_run_briefed_at(task_id)
    }
    fn owed_answers(&self, task_id: &str) -> Option<Value> {
        self.ports.owed_answers(task_id)
    }
    fn answers_handed_over(&self, task_id: &str, answers: &[Value]) -> PortResult<Option<Value>> {
        self.ports.answers_handed_over(task_id, answers)
    }
    fn mirror_questions(&self, task_id: &str, listed: &[Value]) -> PortResult<Option<Value>> {
        self.ports.mirror_questions(task_id, listed)
    }
    fn node_run_is_open(&self, task_id: &str) -> bool {
        self.ports.node_run_is_open(task_id)
    }
    fn close_node_run(&self, task_id: &str) -> PortResult<()> {
        self.ports.close_node_run(task_id)
    }
    fn set_dispatch_state(&self, args: &Value) -> PortResult<Value> {
        self.ports.set_dispatch_state(args.clone())
    }
    fn add_comment(&self, args: &Value) -> PortResult<()> {
        self.ports.add_comment(args.clone()).map(drop)
    }
    fn update(&self, args: &Value) -> PortResult<Value> {
        self.ports.update(args.clone())
    }
    fn project_paused(&self, project_id: &str) -> bool {
        self.ports.project_paused(Some(project_id)).unwrap_or(false)
    }
    fn is_archived(&self, task_id: &str) -> bool {
        self.ports.is_archived(task_id)
    }
    fn raise_agent_usage(&self, args: &Value) -> PortResult<Value> {
        self.ports.raise_agent_usage(args.clone())
    }
    fn remember_attempt_branch(&self, task_id: &str, branch: &str) -> PortResult<()> {
        self.ports.remember_attempt_branch(task_id, branch)
    }
    fn set_delivery_branch(&self, task_id: &str, branch: &str) -> PortResult<()> {
        self.ports.set_delivery_branch(task_id, branch)
    }
    fn record_delivery(&self, args: &Value) -> PortResult<()> {
        self.ports.record_delivery(args.clone())
    }
    fn deliver_to_review_by_system(&self, args: &Value) -> PortResult<Value> {
        self.ports.deliver_to_review_by_system(args.clone())
    }
    fn claim_interruption(&self, args: &Value) -> PortResult<()> {
        self.ports.claim_interruption(args.clone()).map(drop)
    }
    fn retired_node_runs(&self) -> PortResult<Vec<Value>> {
        self.ports.retired_node_runs()
    }

    fn slot(&self, task_id: &str) -> Option<Value> {
        self.with(|e| e.core.in_flight.borrow().get(task_id).map(slot_json)).flatten()
    }
    fn slots(&self) -> Vec<(String, Value)> {
        self.with(|e| e.core.in_flight.borrow().iter().map(|(id, slot)| (id.clone(), slot_json(slot))).collect()).unwrap_or_default()
    }
    fn set_slot_node(&self, task_id: &str, node: &Value) {
        self.with(|e| {
            if let Some(slot) = e.core.in_flight.borrow_mut().get_mut(task_id) {
                slot.node = (!node.is_null()).then(|| node.clone());
            }
        });
    }
    fn delete_slot(&self, task_id: &str) {
        self.with(|e| e.core.in_flight.borrow_mut().shift_remove(task_id));
    }
    fn begin_run(&self, task_id: &str, session_key: &str) -> u64 {
        self.with(|e| e.begin_run(task_id, session_key)).unwrap_or(0)
    }
    fn end_run(&self, task_id: &str, run_id: u64) {
        self.with(|e| e.end_run(task_id, run_id));
    }
    fn owns_run(&self, task_id: &str, run_id: u64) -> bool {
        self.with(|e| e.owns_run(task_id, run_id)).unwrap_or(false)
    }
    fn bind_run_session(&self, task_id: &str, run_id: u64, session_key: &str) {
        self.with(|e| e.bind_run_session(task_id, run_id, session_key));
    }

    fn ports(&self) -> Arc<dyn RemoteNodePorts> {
        self.ports.node_ports().unwrap_or_else(no_node)
    }
    fn empty_run_host(&self) -> Arc<dyn EmptyRunHost> {
        Arc::new(EngineEmptyRun { ports: self.ports.clone() })
    }
    fn measure_delivery_red(&self, task_id: &str, wait_ceiling_ms: i64, on_slot: Box<dyn FnOnce() + Send>) -> PortFuture<PortResult<Value>> {
        self.ports.measure_delivery_red(task_id, wait_ceiling_ms, on_slot)
    }
}

/// `EmptyRunHost` of the engine. `Send + Sync`, so what needs the engine reads
/// it from the thread it runs on.
pub struct EngineEmptyRun {
    pub ports: Arc<dyn Ports>,
}

fn message(error: PortError) -> String {
    error.message
}

impl EngineEmptyRun {
    fn node(&self) -> Arc<dyn RemoteNodePorts> {
        self.ports.node_ports().unwrap_or_else(no_node)
    }
}

impl EmptyRunHost for EngineEmptyRun {
    fn comments(&self, task_id: &str) -> Result<Vec<Value>, String> {
        let found = self.ports.get(task_id, None).map_err(message)?;
        Ok(found.as_ref().and_then(|f| f.get("comments")).and_then(Value::as_array).cloned().unwrap_or_default())
    }
    fn release_and_requeue(&self, task_id: &str) -> Result<(), String> {
        let engine = current_engine().ok_or_else(|| gone().message)?;
        let args = json!({ "taskId": task_id, "requeue": true, "rollbackAttempt": true });
        engine.release_and_emit(args, true).map(drop).map_err(message)
    }
    fn emit(&self, task: &Value) {
        if let Some(engine) = current_engine() {
            engine.emit(task);
        }
    }
    fn update(&self, task_id: &str, actor: &str, patch: Value) -> Result<Value, String> {
        self.ports.update(json!({ "taskId": task_id, "actor": actor, "by": "dispatcher", "patch": patch })).map_err(message)
    }
    fn add_service_comment(&self, task_id: &str, content: &str) -> Result<(), String> {
        let args = json!({ "taskId": task_id, "author": "system", "kind": "service", "content": content });
        self.ports.add_comment(args).map(drop).map_err(message)
    }
    fn settle_landed(&self, task_id: &str, reason: &str) -> Result<Option<Value>, String> {
        self.ports.settle_landed(json!({ "taskId": task_id, "by": "system", "reason": reason })).map_err(message)
    }
    fn log(&self, text_line: &str, error: Option<&str>) {
        self.ports.log(&dispatcher_log_line(text_line), error);
    }
    fn is_thread_speech(&self, comment: &Value) -> bool {
        self.node().is_thread_speech(comment)
    }
    fn has_pending_question(&self, comments: &[Value]) -> bool {
        self.ports.has_pending_question(comments)
    }
    fn reopened_by_main_red(&self, comments: &[Value]) -> bool {
        self.ports.reopened_by_main_red(comments)
    }
    fn names_mac_only_paths(&self, title: Option<&str>, description: Option<&str>) -> bool {
        self.ports.names_mac_only_paths(title, description)
    }
    fn lacks_capabilities(&self, capabilities: &Value, reported: &[String]) -> bool {
        self.ports.lacks_capabilities(capabilities, reported)
    }
    fn name_of(&self, machine_id: &str) -> Option<String> {
        self.node().name_of(machine_id).filter(|n| !n.is_empty())
    }
    fn has_delivery_landed(&self) -> bool {
        self.ports.has_delivery_landed()
    }
    fn delivery_landed<'a>(&'a self, repo_path: &'a str, commit: &'a str) -> BoxFut<'a, Result<Option<bool>, String>> {
        let answer = self.ports.delivery_landed(repo_path, commit, None);
        Box::pin(async move {
            match answer {
                Some(answer) => answer.await.map_err(message),
                None => Ok(None),
            }
        })
    }
    fn repo_path_of_task(&self, task_id: &str) -> Option<String> {
        self.ports.repo_path_of_task(task_id).filter(|p| text(&json!({ "p": p }), "p").is_some())
    }
    fn main_is_red<'a>(&'a self, repo_path: &'a str) -> BoxFut<'a, Result<bool, String>> {
        let answer = self.ports.main_is_red(repo_path);
        Box::pin(async move {
            match answer {
                Some(answer) => answer.await.map_err(message),
                None => Ok(true),
            }
        })
    }
    fn now_ms(&self) -> i64 {
        self.ports.now_ms()
    }
}
