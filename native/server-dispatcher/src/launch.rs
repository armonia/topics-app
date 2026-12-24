//! `task-dispatcher-launch.ts`: from a claimed card to a running turn.

use std::rc::Rc;

use crate::engine::Engine;
use serde_json::Value;

use crate::ports::ResolvedProject;

#[derive(Default)]
pub struct LaunchState {}

#[allow(unused_variables)]
impl Engine {
    pub async fn launch(self: &Rc<Self>, task_id: &str, settings: Value, resolved: ResolvedProject) {
        todo!()
    }
}

/// `startErrorText(err)`.
#[allow(unused_variables)]
pub fn start_error_text(message: &str) -> String {
    todo!()
}
