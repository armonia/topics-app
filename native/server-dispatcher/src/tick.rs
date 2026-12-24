//! `task-dispatcher-tick.ts`: one pass over one board.

use std::rc::Rc;

use crate::engine::Engine;

#[derive(Default)]
pub struct TickState {}

/// What `prepare_pass` reads once and `claim_pass` consumes. The tick and claim owners fill it.
pub struct TickPlan {}

#[allow(unused_variables)]
impl Engine {
    pub async fn tick(self: &Rc<Self>, project_id: &str) {
        todo!()
    }

    pub async fn prepare_pass(self: &Rc<Self>, project_id: &str) -> Option<TickPlan> {
        todo!()
    }
}
