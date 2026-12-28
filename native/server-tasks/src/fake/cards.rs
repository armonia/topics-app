use serde_json::{json, Value};

use crate::ports::CardPorts;
use crate::side::cards::pull_request::Ran;

use super::FakePorts;

impl FakePorts {
    /// `answers[name][key]`, or `answers[name]` when it is not keyed.
    fn keyed(&self, name: &str, key: &str) -> Value {
        let all = self.answer(name);
        match all.as_object().and_then(|o| o.get(key)) {
            Some(value) => value.clone(),
            None if all.is_object() => Value::Null,
            None => all.clone(),
        }
    }
}

fn text(value: Value) -> Option<String> {
    value.as_str().map(str::to_string)
}

fn outcome(value: Value) -> Result<String, String> {
    match value["error"].as_str() {
        Some(error) => Err(error.into()),
        None => Ok(value["ok"].as_str().unwrap_or_default().into()),
    }
}

impl CardPorts for FakePorts {
    fn broadcast(&self, frame: Value) {
        self.record(json!({ "broadcast": frame }));
    }
    fn record_activity(&self, entry: Value) {
        self.record(json!({ "activity": entry }));
    }
    fn insert_chat_message(&self, row: Value) -> Result<(), String> {
        if self.answer("insert_chat_message").as_str() == Some("fail") {
            return Err("insert failed".into());
        }
        self.record(json!({ "message": row }));
        Ok(())
    }
    fn local_machine_id(&self) -> Result<Option<String>, String> {
        Ok(text(self.answer("local_machine_id").clone()))
    }
    fn machine_base_url(&self, machine_id: &str) -> Result<Option<String>, String> {
        Ok(text(self.keyed("machine_base_url", machine_id)))
    }
    fn machine_seats(&self, machine: &Value, _running: i64) -> i64 {
        machine["slots"].as_i64().unwrap_or(1)
    }
    fn model_skip_ms(&self) -> i64 {
        6 * 60 * 60_000
    }
    fn delegated_delete(&self, path: &str) -> Value {
        self.record(json!({ "delete": path }));
        self.answer("delegated_delete").clone()
    }
    fn attempts_of(&self, task_id: &str) -> Result<Vec<Value>, String> {
        let rows = self.keyed("attempts_of", task_id);
        if let Some(error) = rows["error"].as_str() {
            return Err(error.into());
        }
        Ok(rows.as_array().cloned().unwrap_or_default())
    }
    fn is_chat_busy(&self, _session_key: &str) -> bool {
        false
    }
    fn session_key_of_topic(&self, topic_id: &str) -> Option<String> {
        Some(format!("session:{topic_id}"))
    }
    fn can_wake(&self, _session_key: &str, task_id: &str) -> String {
        text(self.keyed("can_wake", task_id)).unwrap_or_else(|| "wake".into())
    }
    fn paused_project(&self, session_key: &str) -> Option<String> {
        text(self.keyed("paused_project", session_key))
    }
    fn hold_until_resumed(&self, project_id: &str, session_key: &str) {
        self.record(json!({ "hold": project_id, "session": session_key }));
    }
    fn post_chat(&self, body: Value, _sender: Value) -> Option<u16> {
        self.record(json!({ "chat": body }));
        self.answer("post_chat").as_u64().map_or(Some(200), |status| (status > 0).then_some(status as u16))
    }
    fn github_repo(&self, _cwd: &str) -> Result<String, String> {
        outcome(self.answer("github_repo").clone())
    }
    fn run_command(&self, argv: &[String], _cwd: &str) -> Ran {
        self.record(json!({ "run": argv }));
        let r = self.answer("run_command");
        Ran {
            code: r["code"].as_i64().unwrap_or(0),
            out: r["out"].as_str().unwrap_or_default().into(),
            err: r["err"].as_str().unwrap_or_default().into(),
        }
    }
    fn queue_ejection(&self, request: Value) -> Value {
        self.record(json!({ "ejection": request }));
        self.answer("queue_ejection").clone()
    }
    fn enqueue_pull_request(&self, number: i64, head: &str) -> Result<String, String> {
        self.record(json!({ "enqueue": [number, head] }));
        outcome(self.answer("enqueue_pull_request").clone())
    }
    fn delivery_ref(&self, _task_id: &str) -> Option<(String, String)> {
        let r = self.answer("delivery_ref");
        Some((r["repoPath"].as_str()?.into(), r["branch"].as_str()?.into()))
    }
    fn publish_mode_of(&self, _repo_path: &str) -> Option<String> {
        text(self.answer("publish_mode_of").clone())
    }
    fn published_by_origin(&self, _card: &Value) -> bool {
        self.answer("published_by_origin") == &Value::Bool(true)
    }
    fn publish_delivery_branch(&self, request: Value) -> Value {
        self.record(json!({ "publish": request }));
        self.answer("publish_delivery_branch").clone()
    }
    fn transcript_file(&self, session_key: &str, _claude_session_id: &str) -> Option<String> {
        text(self.keyed("transcript_file", session_key))
    }
}
