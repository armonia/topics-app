//! `task-dispatcher-queue.ts`: what the queue says and how a card leaves it.

use std::rc::Rc;

use crate::engine::Engine;
use serde_json::Value;

use crate::api::{StartAnyway, Task};
use crate::ports::PortResult;
use crate::state::Set;
use crate::types::Pending;

#[derive(Default)]
pub struct QueueState {}

#[allow(unused_variables)]
impl Engine {
    pub fn buffer_resume(self: &Rc<Self>, task_id: &str, message: &str, comment_ids: Option<Vec<String>>) {
        todo!()
    }

    pub fn queued_comment_ids(self: &Rc<Self>, queued: &[Pending]) -> Vec<String> {
        todo!()
    }

    pub fn dispatch_work(self: &Rc<Self>) -> Value {
        todo!()
    }

    pub fn memory_queue_snapshot(self: &Rc<Self>) -> Value {
        todo!()
    }

    pub fn emit(self: &Rc<Self>, task: &Task) {
        todo!()
    }

    pub fn notify_memory_queue(self: &Rc<Self>) {
        todo!()
    }

    pub fn memory_start_clear_admitted_when_idle(self: &Rc<Self>, task_id: &str) {
        todo!()
    }

    pub fn memory_start_selected_task(self: &Rc<Self>, project_id: &str) -> Option<String> {
        todo!()
    }

    pub async fn start_anyway(self: &Rc<Self>, project_id: &str, task_id: &str) -> StartAnyway {
        todo!()
    }

    /// `{ ok, load1, cores, own }`.
    pub fn heavy_load_gate(self: &Rc<Self>) -> Option<Value> {
        todo!()
    }

    pub fn note_hold(self: &Rc<Self>, noted: &Set, task: &Task, why: &str, slot: Option<&str>) {
        todo!()
    }

    pub fn note_heavy_hold(self: &Rc<Self>, task: &Task, why: &str) {
        todo!()
    }

    pub fn note_cap_hold(self: &Rc<Self>, task: &Task, why: &str) {
        todo!()
    }

    pub fn absorb_weight(self: &Rc<Self>, task: &Task, weight: Option<&str>) -> bool {
        todo!()
    }

    /// `args` is the argument of `svc.release`; `announce` is `opts.announce !== false`.
    pub fn release_and_emit(self: &Rc<Self>, args: Value, announce: bool) -> PortResult<Task> {
        todo!()
    }

    pub fn clear_grace(self: &Rc<Self>, task_id: &str) {
        todo!()
    }
}
