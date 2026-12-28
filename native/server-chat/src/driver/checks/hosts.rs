//! The board, cure and daily fakes of the `checks` parity operations.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use crate::checks::topics_check::*;
use crate::checks::topics_check_cures::*;
use crate::checks::topics_check_daily::*;
use crate::ports::*;

use super::{os, parse, s, strings, Fake};

fn constants(v: &Value) -> BoardConstants {
    BoardConstants {
        node_unreachable_error: s(&v["nodeUnreachableError"]),
        waiting_memory_reason: s(&v["waitingMemoryReason"]),
        plan_spent_note: s(&v["planSpentNote"]),
        empty_run_pin_ms: v["emptyRunPinMs"].as_i64().unwrap_or(0),
    }
}

pub(super) fn enters(args: &Value, content: &str, status: &str) -> bool {
    args["enters"].as_array().is_some_and(|a| a.iter().any(|p| p[0] == content && p[1] == status))
}

impl CheckHost for Fake {
    fn board(&self) -> BoardConstants {
        constants(&self.args["board"])
    }
    fn status_event_enters(&self, content: &str, status: &str) -> bool {
        enters(&self.args, content, status)
    }
    fn owner_names(&self) -> Vec<String> {
        strings(&self.args["ownerNames"])
    }
    fn wait_on_person(&self, row: &Value, _owners: &[String]) -> Option<String> {
        os(&self.args["waits"][s(&row["id"])]).map(str::to_string)
    }
    fn agent_is_working(&self, state: Option<&str>) -> bool {
        state.is_some_and(|state| strings(&self.args["workingStates"]).iter().any(|s| s == state))
    }
    fn asks_only_approval(&self, text: &str) -> bool {
        strings(&self.args["approvalOnly"]).iter().any(|a| a == text)
    }
    fn agent_asks_in_thread(&self, comments: &[Value]) -> bool {
        let asking = strings(&self.args["askingComments"]);
        comments.iter().any(|c| asking.iter().any(|a| Some(a.as_str()) == os(&c["content"])))
    }
    fn queue_reasons(&self, _db: &Connection, rows: &[Value], _now: &str) -> Result<BoardBatch, String> {
        let mut batch = BoardBatch::default();
        for row in rows {
            let id = s(&row["id"]);
            let r = &self.args["reasons"][&id];
            if r.is_object() {
                batch.reasons.insert(id, QueueReason { kind: s(&r["kind"]), tone: s(&r["tone"]) });
            }
        }
        for (id, status) in self.args["parentStatus"].as_object().into_iter().flatten() {
            batch.parent_status.insert(id.clone(), s(status));
        }
        Ok(batch)
    }
    fn local_hostname(&self) -> String {
        s(&self.args["localHost"])
    }
    fn paused_board_notes(&self, _db: &Connection, _at: i64) -> Vec<String> {
        strings(&self.args["pausedNotes"])
    }
    fn ping(&self, url: &str) -> Result<(), String> {
        self.say(json!(["ping", url]));
        Ok(())
    }
}

/// The task service of the cures: an in-memory map that records every call.
pub(super) struct Cured<'a> {
    fake: &'a Fake,
    tasks: Mutex<HashMap<String, Value>>,
}

impl Cured<'_> {
    pub(super) fn new(fake: &Fake) -> Cured<'_> {
        let tasks = fake.args["tasks"].as_object().map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect()).unwrap_or_default();
        Cured { fake, tasks: Mutex::new(tasks) }
    }
    pub(super) fn find(&self, id: &str) -> Option<Value> {
        self.tasks.lock().ok()?.get(id).cloned()
    }
}

impl CureHost for Cured<'_> {
    fn now(&self) -> i64 {
        self.fake.args["now"].as_i64().unwrap_or(0)
    }
    fn board(&self) -> BoardConstants {
        constants(&self.fake.args["board"])
    }
    fn status_event_enters(&self, content: &str, status: &str) -> bool {
        enters(&self.fake.args, content, status)
    }
    fn is_agent_working(&self, state: Option<&str>) -> bool {
        state.is_some_and(|x| strings(&self.fake.args["workingStates"]).iter().any(|w| w == x))
    }
    fn parked_stopped(&self) -> String {
        s(&self.fake.args["parkedStopped"])
    }
    fn get(&self, id: &str) -> Option<Value> {
        self.find(id)
    }
    fn update(&self, input: Value) -> Result<Value, String> {
        self.fake.say(json!(["update", input]));
        let id = s(&input["taskId"]);
        let mut task = self.find(&id).ok_or("gone")?;
        if let (Some(t), Some(patch)) = (task.as_object_mut(), input["patch"].as_object()) {
            t.extend(patch.clone());
        }
        if let Ok(mut tasks) = self.tasks.lock() {
            tasks.insert(id, task.clone());
        }
        Ok(task)
    }
    fn release(&self, input: Value) -> Result<Value, String> {
        self.fake.say(json!(["release", input]));
        self.find(&s(&input["taskId"])).ok_or_else(|| "gone".into())
    }
    fn create(&self, input: Value) -> Result<Value, String> {
        self.fake.say(json!(["create", input]));
        Ok(json!({ "id": "new-card" }))
    }
    fn add_comment(&self, input: Value) -> Result<(), String> {
        self.fake.say(json!(["comment", input]));
        Ok(())
    }
    fn close_node_run(&self, id: &str) -> Result<(), String> {
        self.fake.say(json!(["closeRun", id]));
        Ok(())
    }
    fn gate_automation_card(&self, _input: Value) -> Result<Option<Value>, String> {
        Ok(os(&self.fake.args["merged"]).map(|id| json!({ "id": id })))
    }
    fn reassign(&self, task: &Value) -> bool {
        self.fake.say(json!(["reassign", task["id"]]));
        true
    }
    fn emit_task(&self, task: &Value) {
        self.fake.say(json!(["emit", task["id"]]));
    }
    fn breaker_failure(&self, machine: &str) {
        self.fake.say(json!(["failure", machine]));
    }
    fn breaker_is_open(&self, machine: &str) -> bool {
        strings(&self.fake.args["openBreakers"]).iter().any(|m| m == machine)
    }
    fn wake_fail_threshold(&self) -> u32 {
        self.fake.args["wakeFailThreshold"].as_u64().unwrap_or(0) as u32
    }
    fn resource_floor_active(&self) -> bool {
        self.fake.args["floorActive"] != false
    }
    fn memory_silence(&self) -> Option<String> {
        os(&self.fake.args["silence"]).map(str::to_string)
    }
    fn run_silent_node_cure(&self, _sample: &Sample) -> Result<Vec<CureReport>, String> {
        parse(&self.fake.args["silentReports"]).or_else(|_| Ok(Vec::new()))
    }
}

impl DailyHost for Fake {
    fn now(&self) -> i64 {
        self.args["now"].as_i64().unwrap_or(0)
    }
    fn topics_check_setting(&self) -> Option<String> {
        os(&self.args["setting"]).map(str::to_string)
    }
    fn output_language(&self) -> Option<String> {
        os(&self.args["language"]).map(str::to_string)
    }
    fn zoned_hour_day(&self, _ms: i64) -> (u32, String) {
        (self.args["hour"].as_u64().unwrap_or(0) as u32, s(&self.args["day"]))
    }
    fn provider(&self) -> Option<String> {
        os(&self.args["provider"]).map(str::to_string)
    }
    fn complete(&self, prompt: &str, model: Option<&str>, _timeout: i64) -> Result<String, String> {
        self.say(json!(["ask", prompt, model]));
        match os(&self.args["answer"]) {
            Some(a) => Ok(a.to_string()),
            None => Err(s(&self.args["askError"])),
        }
    }
    fn topics_home(&self) -> PathBuf {
        PathBuf::from(s(&self.args["home"]))
    }
    fn github_get(&self, path: &str) -> Result<String, String> {
        os(&self.args["github"][path]).map(str::to_string).ok_or_else(|| "github 404".into())
    }
}

pub(super) struct Cards<'a>(pub(super) &'a Fake);

impl DailyCards for Cards<'_> {
    fn open_daily(&self, _inv: &InvestigationSettings, title: &str, body: &str) -> Result<Opened, String> {
        self.0.say(json!(["daily", title, body]));
        Ok(Opened { outcome: "capped", card_id: None })
    }
    fn open_perf(&self, _inv: &InvestigationSettings, f: &PerfCard) -> Result<Opened, String> {
        self.0.say(json!(["perf", f.key, f.title, f.body]));
        Ok(Opened { outcome: "opened", card_id: Some("c1".into()) })
    }
}
