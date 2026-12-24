//! Foreign functions of the tick part: the card's lifetime ceiling (tasks),
//! the block signal (capacity) and the node child test (nodes).

use serde_json::Value;

use crate::api::Task;

pub trait TickPorts: Send + Sync {
    /// `stopCardsOverCap` of `card-spend-cap.ts`, over the launchable cards:
    /// the ids it stopped. The host binds its store, attempts and broadcast.
    fn stop_cards_over_cap(&self, cards: &[Task]) -> Vec<String>;
    /// `publishDispatchBlock(floor, daySpend, pressure)`: the thread line.
    fn publish_dispatch_block(&self, floor: Option<&str>, day_spend: Option<&str>, pressure: Option<&str>) -> Option<String>;
    /// `isNodeChildRun` of `node-child-run.ts`.
    fn is_node_child_run(&self, task: &Value) -> bool;
    /// `deps.attempts` is there (the fan out needs it).
    fn has_attempts(&self) -> bool;
}

#[cfg(any(test, feature = "fake"))]
impl TickPorts for crate::fake::Fake {
    fn stop_cards_over_cap(&self, _cards: &[Task]) -> Vec<String> {
        Vec::new()
    }
    fn publish_dispatch_block(&self, floor: Option<&str>, day_spend: Option<&str>, pressure: Option<&str>) -> Option<String> {
        floor.or(day_spend).or(pressure).map(str::to_string)
    }
    fn is_node_child_run(&self, task: &Value) -> bool {
        task.get("claudeTaskId").and_then(Value::as_str).is_some_and(|id| id.starts_with("node-child:"))
    }
    fn has_attempts(&self) -> bool {
        false
    }
}
