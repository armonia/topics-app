//! Foreign functions used by the fan-out (and the launch): the attempt store
//! (`task-attempts.ts`, it writes `task_attempts`), `shared/task-attempt.ts` and
//! `shared/workflow.ts`. Attempt rows travel as the camelCase JSON of the TS.

use serde_json::Value;

use crate::ports::PortResult;

pub trait FanoutPorts: Send + Sync {
    /// `deps.attempts` is there.
    fn has_attempts(&self) -> bool;
    fn attempt_list(&self, task_id: &str) -> PortResult<Vec<Value>>;
    /// `{ taskId, idx, model }`: the new row.
    fn attempt_create(&self, input: Value) -> PortResult<Value>;
    fn attempt_bind(&self, id: &str, patch: Value) -> PortResult<()>;
    fn attempt_finish(&self, id: &str, patch: Value) -> PortResult<()>;
    fn attempt_clear(&self, task_id: &str) -> PortResult<()>;
    /// `attempts.setNoLocalChecksReservation?.(taskId, gb)`.
    fn attempt_set_no_local_checks_reservation(&self, task_id: &str, reservation_gb: f64) -> PortResult<()>;
    /// `deps.deleteWorktree` is there.
    fn has_delete_worktree(&self) -> bool;
    /// `awaitsHuman(task)`.
    fn awaits_human(&self, task: &Value) -> bool;
    /// `attemptHasWork(attempt)`.
    fn attempt_has_work(&self, attempt: &Value) -> bool;
    /// `formatFanoutComment(rows)`.
    fn format_fanout_comment(&self, rows: &[Value]) -> String;
}

#[cfg(any(test, feature = "fake"))]
pub mod fake_impl {
    use std::sync::{Mutex, PoisonError};

    use serde_json::json;

    use super::*;
    use crate::fake::Fake;

    /// The attempt history of the fake.
    #[derive(Default)]
    pub struct AttemptData {
        pub rows: Mutex<Vec<Value>>,
    }

    fn merge(row: &mut Value, patch: &Value) {
        if let (Some(row), Some(patch)) = (row.as_object_mut(), patch.as_object()) {
            row.extend(patch.clone());
        }
    }

    impl Fake {
        pub fn attempts(&self) -> Vec<Value> {
            self.other::<AttemptData>().rows.lock().unwrap_or_else(PoisonError::into_inner).clone()
        }

        fn edit_attempt(&self, id: &str, patch: &Value) {
            let data = self.other::<AttemptData>();
            let mut rows = data.rows.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(row) = rows.iter_mut().find(|r| r["id"] == id) {
                merge(row, patch);
            }
        }
    }

    impl FanoutPorts for Fake {
        fn has_attempts(&self) -> bool {
            true
        }
        fn attempt_list(&self, task_id: &str) -> PortResult<Vec<Value>> {
            Ok(self.attempts().into_iter().filter(|r| r["taskId"] == task_id).collect())
        }
        fn attempt_create(&self, input: Value) -> PortResult<Value> {
            self.note("attemptCreate", input.clone());
            if let Some(fail) = self.take("attemptCreate").filter(|f| !f.is_null()) {
                return Err(crate::fake::thrown(&fail));
            }
            let data = self.other::<AttemptData>();
            let mut rows = data.rows.lock().unwrap_or_else(PoisonError::into_inner);
            let mut row = json!({ "id": format!("attempt-{}", rows.len() + 1), "state": "running" });
            merge(&mut row, &input);
            rows.push(row.clone());
            Ok(row)
        }
        fn attempt_bind(&self, id: &str, patch: Value) -> PortResult<()> {
            self.note("attemptBind", json!([id, patch]));
            self.edit_attempt(id, &patch);
            Ok(())
        }
        fn attempt_finish(&self, id: &str, patch: Value) -> PortResult<()> {
            self.note("attemptFinish", json!([id, patch]));
            self.edit_attempt(id, &patch);
            Ok(())
        }
        fn attempt_clear(&self, task_id: &str) -> PortResult<()> {
            self.note("attemptClear", json!(task_id));
            self.other::<AttemptData>().rows.lock().unwrap_or_else(PoisonError::into_inner).retain(|r| r["taskId"] != task_id);
            Ok(())
        }
        fn attempt_set_no_local_checks_reservation(&self, _task_id: &str, _reservation_gb: f64) -> PortResult<()> {
            Ok(())
        }
        fn has_delete_worktree(&self) -> bool {
            true
        }
        fn awaits_human(&self, task: &Value) -> bool {
            task["status"] == "review"
        }
        fn attempt_has_work(&self, attempt: &Value) -> bool {
            attempt["commit"].as_str().is_some_and(|c| !c.is_empty()) && attempt["filesChanged"].as_f64().unwrap_or(0.0) > 0.0
        }
        fn format_fanout_comment(&self, rows: &[Value]) -> String {
            if !self.script("sentinel").is_null() {
                return format!("\u{a7}fanout\u{a7}{}", Value::from(rows.to_vec()));
            }
            format!("fan-out: {}", rows.len())
        }
    }
}
