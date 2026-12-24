use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use crate::ports::CommentPorts;

use super::FakePorts;

impl CommentPorts for FakePorts {
    fn gate_nudge(&self, claim: &Value, text: &str, now: &str, _task_id: &str) -> Value {
        let repeats = claim["repeats"].as_i64().unwrap_or(0) + 1;
        json!({ "text": format!("{text} #{repeats}"), "claim": { "at": now, "fingerprint": text, "repeats": repeats } })
    }

    fn promote_review_preview(&self, _db: &Connection, task_id: &str) {
        self.record(json!(["promoteReviewPreview", task_id]));
    }

    fn delivery_claim_notes(&self, _db: &Connection, task_id: &str, _project_id: Option<&str>) -> Vec<Value> {
        self.record(json!(["annotateDeliveryClaims", task_id]));
        Vec::new()
    }
}
