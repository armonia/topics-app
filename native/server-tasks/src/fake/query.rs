//! Fake answers. The parity test replaces the same modules on Bun's side with
//! stubs that answer the same things.

use std::collections::HashMap;

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use topics_server_shared::shared::workflow::{agent_ask_in_thread, ThreadComment};

use crate::ports::{QueryPorts, ReviewedCard};
use crate::service::thread_text::BoardWords;

use super::FakePorts;

impl FakePorts {
    /// Does the list of answers under `key` name `wanted`?
    fn lists(&self, key: &str, wanted: &str) -> bool {
        self.answer(key).as_array().is_some_and(|all| all.iter().any(|v| v == wanted))
    }
}

impl QueryPorts for FakePorts {
    fn owner_names(&self) -> Vec<String> {
        serde_json::from_value(self.answer("ownerNames").clone()).unwrap_or_default()
    }

    fn wait_on_person(&self, input: &Value, comments: &Value, owner_names: &[String]) -> Option<Value> {
        if self.answer("waitOnPerson").is_null() {
            return None;
        }
        Some(json!({ "input": input, "comments": comments, "owners": owner_names }))
    }

    fn agent_ask_in_thread(&self, comments: &Value) -> Option<String> {
        if self.answer("realReview") == &Value::Bool(true) {
            let said: Vec<ThreadComment> = serde_json::from_value(comments.clone()).ok()?;
            return agent_ask_in_thread(&BoardWords, &said);
        }
        self.answer("agentAsk").as_str().map(Into::into)
    }

    fn waits_line_ask(&self, _description: Option<&str>, _owner_names: &[String]) -> Option<String> {
        self.answer("waitsLine").as_str().map(Into::into)
    }

    fn channel_place_of(&self, topic_name: &str) -> Option<Value> {
        (!self.answer("channelPlace").is_null()).then(|| json!({ "group": topic_name }))
    }

    fn project_is_paused(&self, _db: &Connection, project_id: Option<&str>) -> bool {
        self.answer("pausedProject").as_str().is_some_and(|p| Some(p) == project_id)
    }

    fn preview_of(&self, description: &str) -> String {
        description.chars().take(240).collect()
    }

    fn preview_images_for(&self, _db: &Connection, ids: &[String]) -> HashMap<String, Vec<String>> {
        let slides: HashMap<String, Vec<String>> = serde_json::from_value(self.answer("previewImages").clone()).unwrap_or_default();
        slides.into_iter().filter(|(id, _)| ids.contains(id)).collect()
    }

    fn parse_checks_json(&self, raw: Option<&str>) -> Value {
        match raw {
            Some(raw) if self.answer("realReview") == &Value::Bool(true) => serde_json::from_str(raw).unwrap_or(Value::Null),
            Some(raw) if !raw.is_empty() => json!({ "raw": raw }),
            _ => Value::Null,
        }
    }

    fn parse_checks_progress(&self, raw: Option<&str>) -> Option<Value> {
        raw.map(|r| json!({ "progress": r }))
    }

    fn parse_checks_ci(&self, _raw: Option<&str>) -> Option<Value> {
        None
    }

    fn parse_review_checks(&self, raw: Option<&str>) -> Value {
        match raw {
            Some(raw) if self.answer("realReview") == &Value::Bool(true) => serde_json::from_str(raw).unwrap_or_else(|_| json!([])),
            Some(raw) if !raw.is_empty() => json!([{ "name": "raw", "cmd": raw }]),
            _ => json!([]),
        }
    }

    fn session_live(&self, session_key: &str) -> bool {
        self.lists("liveSessions", session_key)
    }

    fn checks_queued(&self, card: &ReviewedCard) -> bool {
        self.lists("queuedChecks", &card.id)
    }

    fn land_fell(&self, card: &ReviewedCard) -> bool {
        self.lists("fallenLands", &card.id)
    }

    fn main_red(&self, project_id: &str) -> bool {
        self.lists("redMains", project_id)
    }

    fn delegated_sight(&self, got: &Value) -> bool {
        got["task"]["text"].as_str().is_some_and(|text| self.lists("sights", text))
    }

    fn settle_review_approval(&self, db: &Connection, task_id: &str, outcome: &str, by: &str, at: &str, comment: Option<&str>) {
        // The statement of Bun, so the parity of the rows holds.
        let _ = db.execute(
            "UPDATE approvals SET status = ?1, reviewed_by = ?2, review_comment = COALESCE(?3, review_comment), reviewed_at = ?4 \
             WHERE task_id = ?5 AND approval_type = 'review' AND status = 'pending'",
            (outcome, by, comment, at, task_id),
        );
    }

    fn mark_reopened(&self, db: &Connection, task_id: &str, from: &str, to: &str, actor: &str, by: &str, at: &str) {
        if !matches!(from, "done" | "review") || to == "done" || to == from {
            return;
        }
        let done = if from == "done" { "done_actor = NULL, " } else { "" };
        let keep = if actor == "human" { "" } else { " AND (reopened_actor IS NULL OR reopened_actor <> 'human')" };
        let by = if by.is_empty() { "system" } else { by };
        let _ = db.execute(&format!("UPDATE tasks SET {done}reopened_at = ?1, reopened_by = ?2, reopened_actor = ?3 WHERE id = ?4{keep}"), (at, by, actor, task_id));
    }

    fn has_fresh_agent_comment(&self, _db: &Connection, _task_id: &str) -> bool {
        self.answer("freshAgentComment").as_bool().unwrap_or(false)
    }

    fn note_duplicate_preview(&self, _db: &Connection, task_id: &str, path: &str) -> bool {
        self.record(json!(["noteDuplicatePreview", task_id, path]));
        false
    }

    fn derive_queue_reason(&self, card: &Value, context: &Value) -> Result<Value, ()> {
        if self.answer("queueReason").is_null() {
            return Ok(Value::Null);
        }
        // A scripted reason with a kind is answered as written.
        if self.answer("queueReason")["kind"].is_string() {
            return Ok(self.answer("queueReason").clone());
        }
        Ok(json!({ "card": card, "context": context }))
    }

    fn dispatch_signals(&self, _task_id: &str, _in_queue: bool, _held_resume: bool, _dispatch_error: Option<&str>) -> Value {
        json!({ "dispatchBlock": null, "nodeWaking": null, "cloudPaceHold": null, "cloudRefusal": null, "memoryWait": null })
    }

    fn queue_cards(&self, _db: &Connection, ids: &[String]) -> Vec<Value> {
        ids.iter().map(|id| json!({ "id": id })).collect()
    }

    fn requires_from_column(&self, raw: Option<&str>) -> Option<Vec<String>> {
        let list: Vec<String> = raw.unwrap_or("").split(',').filter(|s| !s.is_empty()).map(Into::into).collect();
        (!list.is_empty()).then_some(list)
    }

    fn read_elsewhere(&self, _db: &Connection, rows: &[Value]) -> HashMap<String, Value> {
        let wanted = self.answer("elsewhere");
        rows.iter()
            .filter_map(|r| {
                let id = r["id"].as_str()?;
                wanted.get(id).map(|v| (id.to_string(), v.clone()))
            })
            .collect()
    }

    fn scheduled_review_minutes(&self, _db: &Connection, _project_id: &str) -> i64 {
        self.answer("reviewMinutes").as_i64().unwrap_or(0)
    }

    fn check_stage(&self, _db: &Connection, _project_id: &str, stage: &str, _status: Option<&str>) -> Result<Option<String>, String> {
        match self.answer("stageError").as_str() {
            Some(error) => Err(error.into()),
            None => Ok(Some(stage.into())),
        }
    }
}
