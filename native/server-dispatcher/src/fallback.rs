//! `task-dispatcher-fallback.ts`: another engine when a wall is up.

use std::rc::Rc;

use crate::engine::Engine;
use crate::api::Task;
use crate::types::PlanWait;

#[derive(Default)]
pub struct FallbackState {}

#[allow(unused_variables)]
impl Engine {
    /// `moved`, `reserved` or `None`.
    pub fn on_wall(self: &Rc<Self>, task: &Task, wait: &PlanWait) -> Option<&'static str> {
        todo!()
    }

    pub fn give_back(self: &Rc<Self>, todos: &[Task]) {
        todo!()
    }
}
