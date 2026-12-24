//! `task-dispatcher-resume.ts`: a message back to the card's own session.

use std::rc::Rc;

use crate::engine::Engine;
use crate::api::Task;
use crate::types::ResumeOpts;

#[derive(Default)]
pub struct ResumeState {}

#[allow(unused_variables)]
impl Engine {
    pub fn resume_init(self: &Rc<Self>) {}

    pub async fn resume(self: &Rc<Self>, task_id: &str, message: &str, opts: ResumeOpts) {
        todo!()
    }

    /// `resume` not awaited; a busy database only warns.
    pub fn resume_in_background(self: &Rc<Self>, task_id: String, message: String, opts: ResumeOpts) {
        todo!()
    }

    pub async fn reattach_task(self: &Rc<Self>, task_id: &str) {
        todo!()
    }

    pub fn build_resume(self: &Rc<Self>, task: &Task, message: &str) -> String {
        todo!()
    }

    pub fn on_project_resumed(self: &Rc<Self>, project_id: &str) {
        todo!()
    }

    pub fn dispose_resume(self: &Rc<Self>) {
        todo!()
    }
}
