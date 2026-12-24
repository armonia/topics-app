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

    fn promote_review_preview(&self, _db: &Connection, _task_id: &str) {
        eprintln!("[tasks] not wired: server_review::evidence::shared_previews::SharedPreviews::promote_review_preview");
    }

    fn delivery_claim_notes(&self, _db: &Connection, _task_id: &str, _project_id: Option<&str>) -> Vec<Value> {
        // Fire and forget for the caller: no note is written, and it is said here.
        eprintln!("[tasks] not wired: server_landing annotateDeliveryClaims");
        Vec::new()
    }
}
