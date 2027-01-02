//! Stand-in ports for the tests and the parity driver: an in-process world that
//! logs every effect in order. Never used by the server.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::{json, Value};
use topics_server_core::js::stringify;
use topics_server_core::rusqlite::Connection;

use crate::ports::{AttentionPorts, BootSources, CardTasks, MonitorEnds, NoticeLog, SessionSubjects};

#[derive(Default)]
pub struct World {
    pub now: i64,
    pub db: Option<Connection>,
    pub log: Vec<Value>,
    pub unread: Vec<(String, i64)>,
    pub subagents: HashSet<String>,
    /// The sub-agents an agent, and not the person, wrote to last.
    pub for_parent: HashSet<String>,
    pub engaged: HashSet<String>,
    pub servers: HashSet<(String, String)>,
    pub described: Vec<(String, Value)>,
    /// When the next turn to open began; `None`: nobody knows, as in the recorded cases.
    pub began: Option<String>,
    pub recorded: HashSet<String>,
}

#[derive(Clone, Default)]
pub struct Fake(pub Arc<Mutex<World>>);

impl Fake {
    pub fn world(&self) -> MutexGuard<'_, World> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn log(&self, entry: Value) {
        self.world().log.push(entry);
    }
}

/// A value without its nulls, keys sorted: the same text on both sides.
pub fn canonical(v: &Value) -> Value {
    match v {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().filter(|k| !map[*k].is_null()).collect();
            keys.sort();
            Value::Object(keys.into_iter().map(|k| (k.clone(), canonical(&map[k]))).collect())
        }
        Value::Array(items) => Value::Array(items.iter().map(canonical).collect()),
        other => other.clone(),
    }
}

impl AttentionPorts for Fake {
    fn with_db(&self, work: &mut dyn FnMut(&Connection)) -> bool {
        let world = self.world();
        match &world.db {
            Some(db) => {
                work(db);
                true
            }
            None => false,
        }
    }
    fn broadcast(&self, frame: Value) {
        self.log(json!(["frame", frame]));
    }
    fn now_ms(&self) -> i64 {
        self.world().now
    }
    fn unread_of(&self, topic_id: &str) -> i64 {
        self.world().unread.iter().find(|(t, _)| t == topic_id).map(|(_, n)| *n).unwrap_or(0)
    }
    fn unread_topics(&self) -> Option<HashSet<String>> {
        Some(self.world().unread.iter().filter(|(_, n)| *n > 0).map(|(t, _)| t.clone()).collect())
    }
    fn reset_unread(&self, topic_id: &str) {
        self.log(json!(["resetUnread", topic_id]));
        self.world().unread.retain(|(t, _)| t != topic_id);
    }
    fn record_row(&self, input: &Value) -> Result<Option<Value>, String> {
        self.log(json!(["record", input]));
        let key = input["dedupeKey"].as_str().unwrap_or("").to_string();
        Ok(self.world().recorded.insert(key.clone()).then(|| json!({ "id": key, "title": input["title"] })))
    }
    fn mark_rows_seen(&self, subject: &str, before: Option<&str>) {
        self.log(json!(["markSeen", subject, before]));
    }
    fn send_push(&self, payload: Value, _notice: crate::notices::types::NoticeType) -> Result<(), String> {
        self.log(json!(["push", payload]));
        Ok(())
    }
    fn describe(&self, subject: &str) -> Option<Value> {
        self.world().described.iter().find(|(s, _)| s == subject).map(|(_, d)| d.clone())
    }
    fn build_announcement(&self, fact: &Value) -> Option<Value> {
        let said = stringify(&canonical(fact));
        Some(json!({
            "record": { "kind": fact["kind"], "title": fact["subject"], "body": said, "dedupeKey": said },
            "push": { "title": fact["kind"], "body": said, "url": "/x" },
        }))
    }
    fn is_server_task(&self, subject: &str, task_id: &str) -> bool {
        self.world().servers.contains(&(subject.to_string(), task_id.to_string()))
    }
    fn turn_began(&self, _subject: &str, _last_end: Option<&str>) -> Option<String> {
        self.world().began.clone()
    }
    fn is_subagent(&self, subject: &str) -> bool {
        self.world().subagents.contains(subject)
    }
    fn engage_subagent(&self, subject: &str) {
        self.log(json!(["engage", subject]));
        self.world().engaged.insert(subject.to_string());
    }
    fn subagent_engaged(&self, subject: &str) -> bool {
        self.world().engaged.contains(subject)
    }
    fn answers_parent(&self, subject: &str) -> bool {
        self.world().for_parent.contains(subject)
    }
}

/// The claude provider's wording of a Monitor's end.
pub struct FakeMonitors;

impl MonitorEnds for FakeMonitors {
    fn is_monitor_end(&self, summary: &str) -> bool {
        summary.strip_prefix("Monitor \"").is_some_and(|rest| rest.ends_with("\" stream ended") || rest.ends_with("\" stopped"))
    }
}

/// Fixed answers for the boot, the card sync and the event wiring, from JSON.
#[derive(Default)]
pub struct FakeSources(pub Value);

impl FakeSources {
    fn has(&self, list: &str, key: &str) -> bool {
        self.0[list].as_array().is_some_and(|a| a.iter().any(|v| v == key))
    }
}

impl CardTasks for FakeSources {
    fn wait_on_person(&self, task_id: &str) -> Result<Option<String>, String> {
        if self.has("broken", task_id) {
            return Err("boom".into());
        }
        Ok(self.0["waits"][task_id].as_str().map(str::to_string))
    }
    fn review_words(&self, task_id: &str) -> Result<(Value, bool), String> {
        Ok((self.0["questions"][task_id].clone(), self.has("asks", task_id)))
    }
}

impl BootSources for FakeSources {
    fn topic(&self, topic_id: &str) -> Option<(Option<String>, bool)> {
        let t = self.0["topics"].get(topic_id)?;
        Some((t["sessionKey"].as_str().map(str::to_string), t["archived"] == true))
    }
    fn cli_has_work(&self, session_key: &str) -> bool {
        self.has("busy", session_key)
    }
    fn command_owes_wake(&self, session_key: &str) -> bool {
        self.has("commands", session_key)
    }
    fn subagent_owes_wake(&self, session_key: &str) -> bool {
        self.has("subagents", session_key)
    }
    fn plan_waiting(&self, _session_key: &str, tool_call_id: &str) -> bool {
        self.has("plans", tool_call_id)
    }
    fn dispatched_subjects(&self) -> Vec<String> {
        self.0["dispatched"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect()
    }
}

impl SessionSubjects for FakeSources {
    fn subject_for_session_key(&self, session_key: &str) -> Option<String> {
        self.0["sessions"][session_key].as_str().map(str::to_string)
    }
    fn card_for_session(&self, session_key: &str) -> Option<String> {
        self.0["cards"][session_key].as_str().map(str::to_string)
    }
}

impl NoticeLog for Fake {
    fn update_by_dedupe_key(&self, dedupe_key: &str, title: &str, body: Option<&str>) -> bool {
        let found = self.world().recorded.contains(dedupe_key);
        self.log(json!(["update", dedupe_key, title, body.unwrap_or(""), found]));
        found
    }
}
