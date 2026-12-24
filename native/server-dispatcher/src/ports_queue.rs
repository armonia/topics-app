//! Foreign functions of the queue part: the memory queue snapshot and its
//! publisher (`dispatch-memory-queue.ts`, owned by the context slice). The
//! engine answers what the Bun closures answered.

use serde_json::Value;

/// The closures `task-dispatcher-queue.ts` hands to the snapshot and publisher.
pub trait MemoryQueueHost {
    /// `activeTaskIds`: local runs in flight.
    fn active_task_ids(&self) -> Vec<String>;
    fn waiter_ids(&self) -> Result<Vec<String>, String>;
    /// `svc.queueCards(ids)`.
    fn queue_cards(&self, ids: &[String]) -> Result<Vec<Value>, String>;
    fn can_wait(&self, card: &Value) -> bool;
    fn board_order(&self, project_ids: &[String]) -> Vec<String>;
    fn cost_gb(&self, project_id: Option<&str>, dispatch_weight: Option<&str>) -> f64;
    fn start_gb(&self) -> f64;
    /// `deps.memoryReading/heldMemory/memoryHistory/memoryConsumers`.
    fn memory_reading(&self) -> Option<Value>;
    fn held_memory(&self) -> Option<Value>;
    fn memory_history(&self) -> Option<Value>;
    fn memory_consumers(&self) -> Option<Value>;
    /// `svc.cardsByIds(ids)`.
    fn cards_by_ids(&self, ids: &[String]) -> Result<Vec<Value>, String>;
    /// `deps.broadcast({ type: "task:updated", projectId, task })`.
    fn broadcast_task(&self, task: Value);
}

pub trait QueuePorts: Send + Sync {
    /// `createDispatchMemoryQueueSnapshot(..)()`.
    fn memory_queue_snapshot(&self, host: &dyn MemoryQueueHost) -> Value;
    /// `publisher.emit(task)`: the card with its `dispatchQueue`.
    fn memory_queue_emit(&self, task: &Value, host: &dyn MemoryQueueHost);
    /// `publisher.notify()`.
    fn memory_queue_notify(&self, host: &dyn MemoryQueueHost);
}

/// The fake publisher keeps no queue: every card goes out with `dispatchQueue: null`.
#[cfg(any(test, feature = "fake"))]
impl QueuePorts for crate::fake::Fake {
    fn memory_queue_snapshot(&self, host: &dyn MemoryQueueHost) -> Value {
        let ids = host.waiter_ids().unwrap_or_default();
        let waiting: Vec<Value> = host
            .queue_cards(&ids)
            .unwrap_or_default()
            .into_iter()
            .filter(|c| host.can_wait(c))
            .collect();
        serde_json::json!({ "queue": waiting, "running": host.active_task_ids(), "startGB": host.start_gb() })
    }
    fn memory_queue_emit(&self, task: &Value, host: &dyn MemoryQueueHost) {
        let mut task = task.clone();
        if let Some(object) = task.as_object_mut() {
            object.insert("dispatchQueue".into(), Value::Null);
        }
        host.broadcast_task(task);
    }
    fn memory_queue_notify(&self, _host: &dyn MemoryQueueHost) {}
}
