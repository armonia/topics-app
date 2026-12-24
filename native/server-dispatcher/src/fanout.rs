//! `task-dispatcher-fanout.ts`: N attempts on one card.

use std::rc::Rc;

use crate::engine::Engine;
use serde_json::Value;

use crate::ports::ResolvedProject;

#[derive(Default)]
pub struct FanoutState {}

#[allow(unused_variables)]
impl Engine {
    pub async fn launch_fan_out(self: &Rc<Self>, task_id: &str, n: u32, settings: Value, resolved: ResolvedProject) {
        todo!()
    }

    pub async fn recover_orphaned_fan_out(self: &Rc<Self>, task_id: &str) {
        todo!()
    }

    pub async fn cleanup_worktree(self: &Rc<Self>, worktree_id: &str, preserve_work: bool) {
        todo!()
    }
}
