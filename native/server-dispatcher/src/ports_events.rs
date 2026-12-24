//! Foreign functions used by the board events (`shared/board-questions.ts`).

use serde_json::Value;

pub trait EventsPorts: Send + Sync {
    /// `hasDeliveredWork(task)`.
    fn has_delivered_work(&self, task: &Value) -> bool;
}

#[cfg(any(test, feature = "fake"))]
impl EventsPorts for crate::fake::Fake {
    fn has_delivered_work(&self, task: &Value) -> bool {
        task["deliveryBranch"].as_str().is_some_and(|b| !b.is_empty())
    }
}
