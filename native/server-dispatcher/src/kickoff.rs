//! `task-dispatcher-kickoff.ts`: the first message of an agent.

use std::rc::Rc;

use crate::engine::Engine;
use crate::api::Task;

#[derive(Default)]
pub struct KickoffState {}

#[allow(unused_variables)]
impl Engine {
    pub fn lang_for(self: &Rc<Self>, project_id: &str) -> String {
        todo!()
    }

    pub fn build_kickoff(self: &Rc<Self>, task: &Task) -> String {
        todo!()
    }

    pub fn last_agent_words(self: &Rc<Self>, session_key: &str) -> Option<String> {
        todo!()
    }

    pub fn build_fanout_kickoff(self: &Rc<Self>, task: &Task, idx: u32, total: u32) -> String {
        todo!()
    }
}
