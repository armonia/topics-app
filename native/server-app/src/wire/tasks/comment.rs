//! `CommentPorts` for the board.

use serde_json::{json, Value};
use topics_server_agents_around::agents::nudge_gate::{gate_nudge, Now, NudgeClaim};
use topics_server_core::rusqlite::Connection;
use topics_server_tasks::ports::CommentPorts;

use super::Board;

impl CommentPorts for Board {
    fn gate_nudge(&self, claim: &Value, text: &str, now: &str, task_id: &str) -> Value {
        let claim = NudgeClaim {
            at: claim["at"].as_str().map(Into::into),
            fingerprint: claim["fingerprint"].as_str().map(Into::into),
            repeats: claim["repeats"].as_f64().unwrap_or(0.0),
        };
        let verdict = gate_nudge(text, Some(&claim), Now::Iso(now), None, Some(task_id));
        json!({
            "text": verdict.text,
            "claim": { "at": verdict.claim.at, "fingerprint": verdict.claim.fingerprint, "repeats": verdict.claim.repeats as i64 },
        })
    }

    fn promote_review_preview(&self, db: &Connection, task_id: &str) {
        if let Some(previews) = self.card_previews(db) {
            previews.promote_review_preview(db, task_id);
        }
    }

    fn delivery_claim_notes(&self, db: &Connection, task_id: &str, project_id: Option<&str>) -> Vec<Value> {
        self.claim_notes(db, task_id, project_id)
    }
}
