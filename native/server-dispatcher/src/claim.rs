//! `task-dispatcher-claim.ts`: claim the cards of a pass and start them.

use std::rc::Rc;

use crate::engine::Engine;
use crate::tick::TickPlan;

#[derive(Default)]
pub struct ClaimState {}

#[allow(unused_variables)]
impl Engine {
    pub async fn claim_pass(self: &Rc<Self>, project_id: &str, pass: TickPlan) {
        todo!()
    }
}
