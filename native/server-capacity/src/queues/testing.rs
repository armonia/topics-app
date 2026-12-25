//! Stand-ins for the slices of other cards, for the tests and the parity driver
//! only: each one follows a script and writes down what it was asked.

use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

use serde_json::{json, Value};
use tokio::sync::{watch, Notify};

use super::heavy_slot::HeavyPressure;
use super::integration::{Guilty, IntegrationMeasure, IntegrationQueue};
use crate::capacity::num::trim;
use crate::ports::*;

pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Every call, in order. Clones share it.
#[derive(Clone, Default)]
pub struct Events(Arc<Mutex<Vec<Value>>>);

impl Events {
    pub fn push(&self, event: Value) {
        lock(&self.0).push(event);
    }
    pub fn all(&self) -> Vec<Value> {
        lock(&self.0).clone()
    }
    /// The first argument of every call of `name`.
    pub fn of(&self, name: &str) -> Vec<Value> {
        self.all().iter().filter(|e| e[0] == name).map(|e| e[1].clone()).collect()
    }
}

fn has(list: &Value, id: &str) -> bool {
    list.as_array().is_some_and(|l| l.iter().any(|x| x == id))
}

fn strings(list: &Value) -> Vec<String> {
    list.as_array().into_iter().flatten().filter_map(|v| v.as_str().map(str::to_string)).collect()
}

/// A machine whose every reading is set by hand.
pub struct HandMachine {
    pub now: Mutex<i64>,
    pub pressure: Mutex<HeavyPressure>,
    pub dead: Mutex<Vec<i64>>,
}

impl HandMachine {
    pub fn new(now: i64, available_mem_gb: Option<f64>, cpu_pct: Option<f64>) -> Self {
        Self { now: Mutex::new(now), pressure: Mutex::new(HeavyPressure { available_mem_gb, cpu_pct, load_per_core: None }), dead: Mutex::default() }
    }
}

impl HeavySlotMachine for HandMachine {
    fn now_ms(&self) -> i64 {
        *lock(&self.now)
    }
    fn pressure(&self) -> HeavyPressure {
        *lock(&self.pressure)
    }
    fn alive(&self, pid: i64) -> bool {
        !lock(&self.dead).contains(&pid)
    }
}

/// All the memory of the hand-set machine is free.
impl HeavySlotHost for crate::capacity::testing::Machine {
    fn free_mem_bytes(&self) -> f64 {
        self.total_mem_bytes
    }
}

/// The board, git and the CI, as the `world` of a question describes them.
#[derive(Default)]
pub struct ScriptedBoard {
    pub world: Value,
    pub events: Events,
    pub queue: OnceLock<IntegrationQueue<ScriptedBoard>>,
    measures: Mutex<usize>,
    /// How many times each question about a card was asked.
    asked: Mutex<Vec<String>>,
    on_main: Mutex<Vec<String>>,
}

impl ScriptedBoard {
    pub fn queue(world: Value, events: Events) -> IntegrationQueue<ScriptedBoard> {
        let max_batch = world["maxBatch"].as_u64().map(|n| n as usize);
        let queue = IntegrationQueue::new(ScriptedBoard { world, events, ..Self::default() }, max_batch, Some(0));
        let _ = queue.board().queue.set(queue.clone());
        queue
    }

    fn times(&self, what: &str, id: &str) -> usize {
        let key = format!("{what} {id}");
        let mut asked = lock(&self.asked);
        let before = asked.iter().filter(|k| **k == key).count();
        asked.push(key);
        before
    }

    fn fails(&self, what: &str, id: &str) -> Result<(), PortError> {
        if has(&self.world[what], id) { Err(format!("{what} {id}")) } else { Ok(()) }
    }

    fn request(&self, project: &str, ids: &Value) {
        for id in strings(ids) {
            if let Some(queue) = self.queue.get() {
                queue.request(project, &id);
            }
        }
    }
}

impl IntegrationBoard for ScriptedBoard {
    async fn measure(&self, project: &str, ids: &[String]) -> Result<IntegrationMeasure, PortError> {
        let n = {
            let mut measures = lock(&self.measures);
            *measures += 1;
            (*measures - 1).to_string()
        };
        self.request(project, &self.world["during"][&n]);
        let pending = self.queue.get().map(|q| q.pending(project));
        self.events.push(json!(["measure", ids, pending]));
        tokio::task::yield_now().await;
        let script = &self.world["measures"][&n];
        if let Some(error) = script["throws"].as_str() {
            return Err(error.into());
        }
        let conflicting = &self.world["conflicting"];
        let measured: Vec<String> = ids.iter().filter(|id| !has(conflicting, id)).cloned().collect();
        let conflicts: Vec<Value> = ids.iter().filter(|id| has(conflicting, id)).map(|id| json!({ "taskId": id, "why": "conflitto su a.ts" })).collect();
        let together = strings(&self.world["badTogether"]);
        let on_main = lock(&self.on_main);
        let red = measured.iter().any(|id| has(&self.world["bad"], id))
            || (!together.is_empty() && together.iter().all(|id| measured.contains(id) || on_main.contains(id)));
        let verdict = if measured.is_empty() { "empty" } else if red { "fail" } else { "pass" };
        let mut out = json!({ "measured": measured, "conflicts": conflicts, "verdict": verdict });
        if verdict != "empty" {
            out["commit"] = json!("c0ffee1234");
        }
        if red {
            out["why"] = json!("unit-ci rosso");
        }
        for (key, value) in script.as_object().into_iter().flatten() {
            out[key] = value.clone();
        }
        serde_json::from_value(out).map_err(|e| e.to_string())
    }
    async fn land(&self, project: &str, id: &str) -> Result<(), PortError> {
        self.events.push(json!(["land", id]));
        self.request(project, &self.world["onLand"][id]);
        tokio::task::yield_now().await;
        self.fails("landFails", id)?;
        lock(&self.on_main).push(id.to_string());
        Ok(())
    }
    async fn bounce(&self, _project: &str, id: &str, why: &str) -> Result<(), PortError> {
        self.events.push(json!(["bounce", id, why]));
        self.fails("bounceFails", id)
    }
    fn still_wanted(&self, _project: &str, id: &str) -> Result<bool, PortError> {
        let n = self.times("wanted", id);
        if self.world["wantedFailsAt"][id].as_u64() == Some(n as u64) {
            return Err(format!("wanted {id}"));
        }
        Ok(self.world["wantedFor"][id].as_u64().is_none_or(|most| (n as u64) < most))
    }
    fn solo(&self, _project: &str, id: &str) -> Result<bool, PortError> {
        self.fails("soloFails", id)?;
        Ok(has(&self.world["solo"], id))
    }
    fn give_up(&self, _project: &str, id: &str, why: &str) -> Option<Result<(), PortError>> {
        self.world["givesUp"].as_bool()?;
        self.events.push(json!(["giveUp", id, why]));
        Some(self.fails("giveUpFails", id))
    }
    fn abandons(&self) -> bool {
        self.world["abandons"].as_bool().unwrap_or(false)
    }
    fn abandon(&self, _project: &str, id: &str, why: &str) -> Result<(), PortError> {
        self.events.push(json!(["abandon", id, why]));
        self.fails("abandonFails", id)
    }
    fn dropped(&self, _project: &str, id: &str) {
        self.events.push(json!(["dropped", id]));
    }
    fn note(&self, id: &str, text: &str) {
        self.events.push(json!(["note", id, text]));
    }
    fn on_green(&self, id: &str) {
        self.events.push(json!(["green", id]));
    }
    fn log(&self, line: &str) {
        self.events.push(json!(["log", line]));
    }
    async fn via_merge_queue(&self, _project: &str, id: &str) -> Result<bool, PortError> {
        self.fails("directFails", id)?;
        Ok(has(&self.world["direct"], id))
    }
    async fn already_merged(&self, _project: &str, id: &str) -> Result<bool, PortError> {
        self.fails("mergedFails", id)?;
        Ok(has(&self.world["merged"], id))
    }
    fn landed(&self) -> bool {
        self.world["landed"].as_bool().unwrap_or(false)
    }
    async fn bisect(&self, _project: &str, ids: &[String], why: &str) -> Result<Option<Guilty>, PortError> {
        let script = &self.world["bisect"];
        if script.is_null() {
            return Ok(None);
        }
        self.events.push(json!(["bisect", ids, why]));
        match script["throws"].as_str() {
            Some(error) => Err(error.into()),
            None => serde_json::from_value(script["answer"].clone()).map_err(|e| e.to_string()),
        }
    }
    fn crashed(&self, _project: &str, error: &str) {
        self.events.push(json!(["crashed", error]));
    }
}

/// The end rules of the other slices. Their sentences come from the question,
/// written by the code of Bun; the short ones are repeated here.
#[derive(Default)]
pub struct WrittenRules {
    /// By `[end, cause, detail, resumes]`.
    pub notices: Value,
    /// By error text.
    pub classified: Value,
}

const OUTAGES: [&str; 2] = ["api-unavailable", "broker-died"];
const RESUMABLE: [&str; 7] = ["server-shutdown", "watchdog", "wall-clock", "rate-limit", "tool-budget", "api-unavailable", "broker-died"];

impl TurnEndRules for WrittenRules {
    fn classify(&self, error: &str) -> TurnEnd {
        serde_json::from_value(self.classified[error].clone()).unwrap_or_default()
    }
    fn notice(&self, info: &TurnEnd, resumes: bool) -> Option<String> {
        self.notices[json!([info.end, info.cause, info.detail, resumes]).to_string()].as_str().map(str::to_string)
    }
    fn resumes_by_itself(&self, cause: Option<&str>, blocks: &[Value], direct_answer: &dyn Fn() -> bool) -> bool {
        cause.is_some_and(|c| RESUMABLE.contains(&c)) && !self.outage_cut_not_resent(cause, blocks, direct_answer)
    }
    fn outage_cut_not_resent(&self, cause: Option<&str>, blocks: &[Value], direct_answer: &dyn Fn() -> bool) -> bool {
        let woken = |b: &Value| b["kind"] == "woken" && b["source"] != "command";
        cause.is_some_and(|c| OUTAGES.contains(&c)) && (blocks.iter().any(woken) || !direct_answer())
    }
    fn is_wanted_stop(&self, cause: Option<&str>) -> bool {
        cause.is_some_and(|c| ["user", "stall", "superseded", "wall-clock"].contains(&c))
    }
    fn missing_final_text(&self, content: &str, blocks: &[Value], final_text: &str) -> String {
        if trim(final_text).is_empty() {
            return String::new();
        }
        if let Some(rest) = final_text.strip_prefix(content).filter(|rest| !rest.is_empty()) {
            return rest.to_string();
        }
        if content.contains(trim(final_text)) {
            return String::new();
        }
        let after_tools = blocks.iter().rposition(|b| b["kind"] == "tool").map_or(0, |i| i + 1);
        let tail: String = blocks[after_tools..].iter().filter(|b| b["kind"] == "text").filter_map(|b| b["text"].as_str()).collect();
        if trim(&tail).is_empty() {
            return final_text.to_string();
        }
        final_text.strip_prefix(tail.as_str()).unwrap_or_default().to_string()
    }
}

/// A turn of the chat route kept in memory. `row` is what the database answers,
/// `"throw"` a database that fails.
#[derive(Default)]
pub struct MemoryTurn {
    pub question: Value,
    pub events: Events,
    pub content: String,
    pub thinking: String,
    pub blocks: Vec<Value>,
    saves: u64,
}

impl MemoryTurn {
    /// `question`: `row`, `live`, `closed`, `direct`, `topicId`, `saveEvery`, `saveFailsAt`, `now`.
    pub fn new(question: Value, events: Events) -> Self {
        let live = question["live"].clone();
        Self {
            events,
            content: live["content"].as_str().unwrap_or_default().to_string(),
            thinking: live["thinking"].as_str().unwrap_or_default().to_string(),
            blocks: live["blocks"].as_array().cloned().unwrap_or_default(),
            saves: 0,
            question,
        }
    }

    fn grow(&mut self, kind: &str, text: &str) {
        match self.blocks.last_mut().filter(|b| b["kind"] == kind) {
            Some(last) => last["text"] = json!(format!("{}{text}", last["text"].as_str().unwrap_or_default())),
            None => self.blocks.push(json!({ "kind": kind, "text": text })),
        }
    }
}

impl LateTurn for MemoryTurn {
    fn now_ms(&self) -> i64 {
        self.question["now"].as_i64().unwrap_or(0)
    }
    fn session_key(&self) -> &str {
        "topic:t"
    }
    fn topic_id(&self) -> Option<&str> {
        self.question["topicId"].as_str()
    }
    fn row_id(&self) -> String {
        "row".into()
    }
    fn direct_answer(&self) -> bool {
        self.question["direct"] == true
    }
    fn is_closed(&self) -> bool {
        self.question["closed"] != false
    }
    fn read_row(&self) -> Result<Option<ClosedRow>, PortError> {
        if self.question["row"] == "throw" {
            return Err("row unreadable".into());
        }
        serde_json::from_value(self.question["row"].clone()).map_err(|e| e.to_string())
    }
    fn blocks(&self) -> Vec<Value> {
        self.blocks.clone()
    }
    fn set_blocks(&mut self, blocks: Vec<Value>) {
        self.blocks = blocks;
    }
    fn push_block(&mut self, block: Value) {
        self.blocks.push(block);
    }
    fn set_blocks_bytes(&mut self, bytes: usize) {
        self.events.push(json!(["bytes", bytes]));
    }
    fn content(&self) -> String {
        self.content.clone()
    }
    fn set_content(&mut self, content: String) {
        self.content = content;
    }
    fn thinking(&self) -> String {
        self.thinking.clone()
    }
    fn set_thinking(&mut self, thinking: String) {
        self.thinking = thinking;
    }
    fn append_text_block(&mut self, text: &str) {
        self.grow("text", text);
    }
    fn append_thinking_block(&mut self, text: &str) {
        self.grow("thinking", text);
    }
    fn save(&mut self, force: bool) -> Result<(), PortError> {
        self.events.push(json!(["save", force, self.content, self.blocks]));
        self.saves += 1;
        if self.question["saveFailsAt"].as_u64() == Some(self.saves) { Err("disk full".into()) } else { Ok(()) }
    }
    fn broadcast(&mut self, frame: Value) {
        self.events.push(json!(["broadcast", frame]));
    }
    fn final_text(&self, message: &Value) -> Option<String> {
        message["result"].as_str().map(str::to_string)
    }
    fn save_every(&self) -> u64 {
        self.question["saveEvery"].as_u64().unwrap_or(10)
    }
    fn on_open(&mut self) {
        self.events.push(json!(["open"]));
    }
    fn on_close(&mut self) {
        self.events.push(json!(["close"]));
    }
    fn warn(&mut self, line: &str, error: Option<&str>) {
        self.events.push(json!(["warn", line, error]));
    }
}

/// The client of the server's line. `question`: `base` (`"throw"` fails),
/// `grants`, and `stop`, `"base"` to stop while the server is being looked for.
pub struct ScriptedClient {
    pub question: Value,
    pub events: Events,
    pub stop: Arc<watch::Sender<bool>>,
    /// With `stop: "wait"` the answer comes only when this opens.
    pub gate: Arc<Notify>,
}

impl HeavySlotClient for ScriptedClient {
    type Lease = String;
    async fn resolve_base(&self, _port: &str) -> Result<Option<String>, PortError> {
        if self.question["stop"] == "base" {
            self.stop.send_replace(true);
        }
        self.events.push(json!(["base"]));
        match self.question["base"].as_str() {
            Some("throw") => Err("no port".into()),
            base => Ok(base.map(str::to_string)),
        }
    }
    async fn acquire(&self, base: &str, label: &str, _max_wait_ms: f64) -> Option<String> {
        self.events.push(json!(["acquire", base, label]));
        if self.question["stop"] == "wait" {
            self.gate.notified().await;
        }
        (self.question["grants"] == true).then(|| "w1".to_string())
    }
    async fn release(&self, lease: String) {
        self.events.push(json!(["release", lease]));
    }
}
