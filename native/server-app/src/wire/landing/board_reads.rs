//! What a read of the board asks the landing, which building the flow does
//! itself: a flow not built yet knows nothing.

use super::LandingDesk;

impl LandingDesk {
    /// A node's delivery is being measured here, or waits for a place.
    pub(crate) fn measures_on_a_node(&self, task_id: &str) -> bool {
        self.flow.get().and_then(|flow| flow.node_meter()).is_some_and(|meter| meter.is_measuring(task_id) || meter.is_queued(task_id))
    }

    pub(crate) fn land_fell(&self, project_id: &str, task_id: &str, delivery: Option<&str>) -> bool {
        self.flow.get().is_some_and(|flow| flow.land_fell(project_id, task_id, delivery))
    }

    pub(crate) fn main_was_red(&self, project_id: &str) -> bool {
        self.flow.get().is_some_and(|flow| flow.main_was_red(project_id))
    }
}
