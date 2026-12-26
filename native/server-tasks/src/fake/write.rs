//! The answers of the parity bench (`parity/write.test.ts` stubs the same on Bun).

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use crate::api::Task;
use crate::ports::WritePorts;

use super::FakePorts;

impl WritePorts for FakePorts {
    fn serialize_review_checks(&self, checks: &Value) -> Option<String> {
        checks.as_array().filter(|a| !a.is_empty()).map(|_| topics_server_core::js::stringify(checks))
    }

    fn on_checks_pass(&self, task: &Task) {
        self.record(json!(["onChecksPass", task.id]));
    }

    fn known_project_paths(&self, _db: &Connection) -> Vec<String> {
        serde_json::from_value(self.answer("projectPaths").clone()).unwrap_or_default()
    }

    fn resolve_parked_children(&self, _db: &Connection, task_id: &str, decision: &str, by: &str) -> Result<Option<Value>, String> {
        self.record(json!(["resolveParkedChildren", task_id, decision, by]));
        Ok(Some(self.answer("resolved").clone()).filter(|v| !v.is_null()))
    }

    fn gate_land_action(&self, _db: &Connection, project_id: &str, task_id: &str, force: &Value) -> Value {
        self.record(json!(["gateLand", project_id, task_id, force]));
        self.answer("gate").clone()
    }

    fn enqueue_land(&self, project_id: &str, task_id: &str, force: bool, signer: &str) -> Value {
        self.record(json!(["enqueueLand", project_id, task_id, force, signer]));
        json!({ "position": 1 })
    }

    fn board_broadcast(&self, frame: Value) {
        self.record(json!(["broadcast", frame]));
    }

    fn on_enter_todo(&self, project_id: &str, task_id: &str) {
        self.record(json!(["onEnterTodo", project_id, task_id]));
    }

    fn teardown_task_browser_state(&self, task_id: &str) -> Vec<String> {
        self.record(json!(["teardown", task_id]));
        vec![task_id.to_string()]
    }

    fn stop_card_processes(&self, task_id: &str) {
        self.record(json!(["stopProcesses", task_id]));
    }
}
