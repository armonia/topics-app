//! `task-dispatcher-events.ts`: what the board tells the dispatcher.

use std::rc::Rc;

use crate::engine::Engine;
use crate::api::{NightStatus, Task, Wait};
use crate::ports::PortResult;

#[derive(Default)]
pub struct EventsState {}

#[allow(unused_variables)]
impl Engine {
    pub fn on_enter_todo(self: &Rc<Self>, project_id: &str, task_id: &str) {
        todo!()
    }

    pub fn on_leave_todo(self: &Rc<Self>, task_id: &str) {
        todo!()
    }

    pub fn defer_wait(self: &Rc<Self>, task_id: &str, wait: Wait) -> PortResult<Task> {
        todo!()
    }

    pub fn on_blocker_done(self: &Rc<Self>, task_id: &str) {
        todo!()
    }

    pub fn mark_interrupted(self: &Rc<Self>, by: &str) -> u32 {
        todo!()
    }

    pub async fn cancel_delegated_task(self: &Rc<Self>, task: &Task, outcome: &str) -> bool {
        todo!()
    }

    pub async fn revoke_delegated_capability(self: &Rc<Self>, capability_id: &str) -> usize {
        todo!()
    }

    pub fn shutdown(self: &Rc<Self>) {
        todo!()
    }

    pub fn night_status(self: &Rc<Self>, project_id: &str) -> NightStatus {
        todo!()
    }
}
