//! `task-dispatcher-turn-end.ts`: what happens to the card when its turn ends.

use std::rc::Rc;

use crate::engine::Engine;
use crate::api::Task;
use crate::types::TurnEndInfo;

#[derive(Default)]
pub struct TurnEndState {}

#[allow(unused_variables)]
impl Engine {
    pub fn on_turn_end(self: &Rc<Self>, task_id: &str, turn_ms: Option<i64>, turn_end: Option<TurnEndInfo>, after_command_wait: bool) {
        todo!()
    }

    pub fn settle_stranded_review_chip(self: &Rc<Self>, task: &Task) {
        todo!()
    }
}
