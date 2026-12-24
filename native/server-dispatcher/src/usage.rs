//! `task-dispatcher-usage.ts`: tokens, cents, the live ticker.

use std::rc::Rc;

use crate::engine::Engine;
use serde_json::Value;

use crate::api::Task;
use crate::types::SessionUsage;

#[derive(Default)]
pub struct UsageState {}

#[allow(unused_variables)]
impl Engine {
    pub fn session_usage(self: &Rc<Self>, session_key: &str) -> Option<SessionUsage> {
        todo!()
    }

    pub fn forget_usage(self: &Rc<Self>, task_id: &str) {
        todo!()
    }

    pub fn anchor_usage(self: &Rc<Self>, task_id: &str, session_key: &str, model: Option<&str>) -> Option<SessionUsage> {
        todo!()
    }

    pub fn book_usage_floor(self: &Rc<Self>, task_id: &str, session_key: &str, model: Option<&str>) {
        todo!()
    }

    pub fn record_turn_ms(self: &Rc<Self>, task_id: &str, t0: i64) {
        todo!()
    }

    /// `wait` is `{ at, attempt, cap, free, end }`.
    pub fn broadcast_retry_wait(self: &Rc<Self>, task: &Task, wait: &Value) {
        todo!()
    }

    /// `(key, reason)`.
    pub fn current_machine_block(self: &Rc<Self>) -> Option<(String, String)> {
        todo!()
    }

    pub fn note_current_machine_block(self: &Rc<Self>, task: &Task, block: &(String, String)) {
        todo!()
    }

    pub fn start_live_turn(self: &Rc<Self>, task: &Task, session_key: &str, t0: i64, usage0: Option<SessionUsage>, model: Option<&str>) {
        todo!()
    }

    pub fn end_live_turn(self: &Rc<Self>, task_id: &str) {
        todo!()
    }
}
