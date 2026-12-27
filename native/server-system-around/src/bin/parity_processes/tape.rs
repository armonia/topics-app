//! Replays what a Bun test did: the ports answer from what Bun's own
//! dependencies returned while the test ran.

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, VecDeque};

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_system_around::processes::agent_tool_children as atc;
use topics_server_system_around::processes::{
    command_runs, command_services as services, lifecycle_losses, live_terminals as terms, live_work, ports::*, run_leftovers, swap_freeze,
};

use super::{database, from, numbered, opt, s, Topics};

/// The roster of one step, with the screen and send answers of that step.
pub struct Pty {
    pub topics: Topics,
    pub answers: Value,
}
impl TopicsTerminalsPort for Pty {
    fn topics(&self) -> Option<Vec<terms::LiveTerminal>> {
        if self.answers["topicsThrow"] == true {
            return None;
        }
        self.topics.topics()
    }
    fn topics_screen(&self, id: &str) -> Result<Option<String>, String> {
        match self.answers.get("screen") {
            Some(v) => Ok(v.as_str().map(str::to_string)),
            None => self.topics.topics_screen(id),
        }
    }
    fn topics_send(&self, id: &str, data: &str) -> bool {
        match self.answers.get("sent").and_then(Value::as_bool) {
            Some(sent) => sent,
            None => self.topics.topics_send(id, data),
        }
    }
}

/// One queue per dependency; the last answer repeats.
#[derive(Default)]
struct Queues(RefCell<HashMap<String, (VecDeque<Value>, Value)>>);
impl Queues {
    fn load(&self, step: &Value) {
        for (name, list) in step.as_object().into_iter().flatten() {
            let mut all = self.0.borrow_mut();
            let entry = all.entry(name.clone()).or_default();
            entry.0 = from(list);
        }
    }
    fn take(&self, name: &str) -> Value {
        let mut all = self.0.borrow_mut();
        let entry = all.entry(name.into()).or_default();
        if let Some(next) = entry.0.pop_front() {
            entry.1 = next;
        }
        entry.1.clone()
    }
}

struct Freezing {
    tape: Queues,
    has_note: bool,
    trace: Vec<Value>,
}

fn by_pid(v: Value) -> Option<HashMap<i64, String>> {
    let map: Option<HashMap<String, String>> = from(&v);
    Some(map?.into_iter().filter_map(|(k, v)| Some((k.parse().ok()?, v))).collect())
}

impl FreezerProcesses for Freezing {
    fn process_table(&mut self) -> Option<Vec<atc::PsRow>> {
        from(&self.tape.take("table"))
    }
    fn footprint_kb(&mut self, pid: i64) -> Option<f64> {
        self.tape.take(&format!("footprint:{pid}")).as_f64()
    }
    fn resident_kb(&mut self, pid: i64) -> Option<f64> {
        self.tape.take(&format!("resident:{pid}")).as_f64()
    }
    fn lstart_of(&mut self, _: &[i64]) -> Option<HashMap<i64, String>> {
        by_pid(self.tape.take("lstart"))
    }
    fn stat_of(&mut self, _: &[i64]) -> Option<BTreeMap<i64, String>> {
        by_pid(self.tape.take("stat")).map(|m| m.into_iter().collect())
    }
    fn signal(&mut self, pid: i64, stop: bool) {
        self.trace.push(json!(["signal", pid, if stop { "SIGSTOP" } else { "SIGCONT" }]));
    }
    fn xpc_service_pids(&mut self, pid: i64, _: &str, _: &[atc::PsRow]) -> Vec<i64> {
        from::<Option<Vec<i64>>>(&self.tape.take(&format!("xpc:{pid}"))).unwrap_or_default()
    }
    fn outside_peers(&mut self, _: &[i64]) -> Option<Vec<i64>> {
        from(&self.tape.take("peers"))
    }
}
impl LedgerPort for Freezing {
    fn begin(&mut self, tree: LedgerTreeHead) {
        self.trace.push(json!(["begin", tree]));
    }
    fn add_batch(&mut self, id: &str, batch: LedgerBatch) {
        self.trace.push(json!(["batch", id, batch]));
    }
    fn release(&mut self, id: &str) {
        self.trace.push(json!(["release", id]));
    }
    fn freeze_count(&mut self, root: &LedgerPidRef) -> i64 {
        self.tape.take(&format!("freezeCount:{}", root.pid)).as_i64().unwrap_or(0)
    }
    fn bump_count(&mut self, _: &LedgerPidRef, _: i64) -> i64 {
        self.tape.take("bumpCount").as_i64().unwrap_or(1)
    }
    fn prune_counts(&mut self, _: &dyn Fn(i64) -> bool) {}
}
impl MemSignalPort for Freezing {
    fn signed(&self, n: Option<f64>) -> String {
        n.filter(|n| n.is_finite())
            .map_or("?".into(), |n| format!("{}{}", if n >= 0.0 { "+" } else { "" }, topics_server_system_around::processes::jsish::to_fixed(n, 1)))
    }
    fn swap_signs(&self, _: &SwapVerdict) -> String {
        s(&self.tape.take("signs")).into()
    }
    fn swap_reason_it(&self, _: &SwapVerdict) -> String {
        s(&self.tape.take("reason")).into()
    }
}
impl FreezerWorld for Freezing {
    fn now(&self) -> i64 {
        self.tape.take("now").as_i64().unwrap_or(0)
    }
    fn sessions(&self) -> Vec<atc::AgentSessionRef> {
        from::<Option<_>>(&self.tape.take("sessions")).unwrap_or_default()
    }
    fn natives(&self) -> Vec<atc::NativeCommandRef> {
        from::<Option<_>>(&self.tape.take("natives")).unwrap_or_default()
    }
    fn guard_roles(&self, _: &[atc::PsRow]) -> atc::GuardRoles {
        from::<Option<_>>(&self.tape.take("roles")).unwrap_or_default()
    }
    fn log(&mut self, line: String) {
        self.trace.push(json!(["log", line]));
    }
    fn our_work_in_flight(&self) -> Option<usize> {
        self.tape.take("inFlight").as_u64().map(|n| n as usize)
    }
    fn note(&mut self, task: &str, text: &str) {
        if self.has_note {
            self.trace.push(json!(["note", task, text]));
        }
    }
    fn announce(&mut self, event: swap_freeze::FreezeEvent) {
        self.trace.push(json!(["announce", event]));
    }
    fn on_freeze_tree(&mut self, root: &atc::ToolRoot) {
        self.trace.push(json!(["onFreeze", root.pid]));
    }
    fn on_thaw_tree(&mut self, root: &atc::ToolRoot, ms: i64) {
        self.trace.push(json!(["onThaw", root.pid, ms]));
    }
}

pub fn freezer(a: &Value) -> Value {
    let mut world = Freezing { tape: Queues::default(), has_note: a["hasNote"] == true, trace: Vec::new() };
    let mut freezer = swap_freeze::SwapFreezer::new();
    let mut out = Vec::new();
    for step in a["steps"].as_array().into_iter().flatten() {
        world.tape.load(&step["tape"]);
        let args = &step["args"];
        let result = match s(&step["do"]) {
            "tick" => {
                freezer.tick(&mut world, &from(&args["swap"]), &from(&args["held"]), &from(&args["brake"]));
                Value::Null
            }
            "release" => {
                freezer.release(&mut world, s(args));
                Value::Null
            }
            "thawAll" => {
                freezer.thaw_all(&mut world, opt(args).unwrap_or("shutdown"));
                Value::Null
            }
            "freezableCommands" => json!(freezer.freezable_commands(&mut world)),
            "frozenMsSince" => json!(freezer.frozen_ms_since(s(&args[0]), args[1].as_i64().unwrap_or(0), world.now())),
            "isHold" => json!(freezer.is_hold(s(args))),
            _ => Value::Null,
        };
        out.push(json!({
            "result": result, "trace": std::mem::take(&mut world.trace), "views": freezer.views(),
            "count": freezer.frozen_count(), "gb": freezer.frozen_gb(), "last": freezer.last_action_at(),
        }));
    }
    json!(out)
}

struct Watching<'a> {
    pass: &'a Value,
    changed: Vec<String>,
}
impl services::ServiceProbes for Watching<'_> {
    fn listeners_of(&mut self, _: &[i64]) -> Option<HashMap<i64, Vec<services::ListenAddress>>> {
        let map: Option<HashMap<String, Vec<services::ListenAddress>>> = from(&self.pass["listeners"]);
        Some(map?.into_iter().filter_map(|(k, v)| Some((k.parse().ok()?, v))).collect())
    }
    fn alive(&mut self, pid: i64) -> bool {
        self.pass["alive"][pid.to_string()] != false
    }
    fn on_change(&mut self, row: &services::ServiceRow) {
        self.changed.push(row.process_id.clone());
    }
    fn serves_html(&mut self, a: &services::ListenAddress) -> bool {
        self.pass["html"][a.port.to_string()] == true
    }
}

pub fn watch(a: &Value) -> Value {
    let mut watch = services::ServiceWatch::new();
    let out: Vec<Value> = a["passes"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|pass| {
            let rows: Vec<services::ServiceRow> = from(&pass["rows"]);
            let mut probes = Watching { pass, changed: Vec::new() };
            let changed = watch.tick(&rows, &mut probes);
            let listen: Vec<_> = rows.iter().map(|r| watch.listen_of(&r.process_id)).collect();
            json!({ "changed": changed, "rows": probes.changed, "listen": listen })
        })
        .collect();
    json!(out)
}

struct Measured<'a>(&'a Value);
impl UsagePort for Measured<'_> {
    fn read_native_usage(&self, _: &str) -> Option<SessionUsage> {
        from(&self.0["usage"])
    }
    fn measured_context(&self, _: &str, _: Option<&str>) -> Option<ContextSize> {
        from(&self.0["context"])
    }
    fn find_claude_transcript(&self, _: &str, _: &str) -> Option<String> {
        opt(&self.0["path"]).map(str::to_string)
    }
    fn read_transcript(&self, _: &str) -> (SessionUsage, Option<ContextSize>) {
        (from(&self.0["usage"]), from(&self.0["context"]))
    }
    fn estimate_basis(&self, _: &[f64]) -> Option<Value> {
        None
    }
}

pub fn child_weight(a: &Value) -> Value {
    let port = Measured(&a["port"]);
    let row = &a["row"];
    if a["cli"] == true {
        json!(live_work::cli_child_weight(&port, s(&row["cwd"]), opt(&row["claudeSessionId"])))
    } else {
        json!(live_work::native_child_weight(&port, opt(&row["sessionKey"]), opt(&row["model"])))
    }
}

struct Rules<'a>(&'a Value);
fn message(v: &Value) -> MessageRow {
    MessageRow { session_key: s(&v["sk"]).into(), id: s(&v["id"]).into(), role: s(&v["ruolo"]).into(), timestamp: s(&v["ts"]).into(), blocks: None }
}
impl ResumeRulesPort for Rules<'_> {
    fn last_recent_messages(&self, _: &Connection, _: i64) -> Vec<MessageRow> {
        self.0["last"].as_array().into_iter().flatten().map(message).collect()
    }
    fn previous_conversation_row(&self, _: &Connection, row: &MessageRow) -> Option<MessageRow> {
        self.0["previous"].get(&row.id).filter(|v| !v.is_null()).map(message)
    }
    fn parse_blocks(&self, row: &MessageRow) -> Value {
        self.0["blocks"][&row.id].clone()
    }
    fn is_background_notice_row(&self, blocks: &Value) -> bool {
        self.0["notices"].as_array().is_some_and(|n| n.contains(blocks))
    }
    fn resume_verdict(&self, _: &Connection, row: &MessageRow, _: &Value, _: &str, _: i64) -> String {
        s(&self.0["verdicts"][&row.session_key]).into()
    }
    fn beat_closes_window(&self, failure: i64, base_url: Option<&str>, beat: &str, _: i64) -> bool {
        let key = format!("{failure}|{}|{beat}", base_url.unwrap_or(""));
        self.0["beats"][&key] == true
    }
}

pub fn losses(a: &Value) -> Value {
    let opts = lifecycle_losses::LossOptions {
        stale_min: a["opts"]["staleMin"].as_f64().unwrap_or(0.0),
        local_machine_id: opt(&a["opts"]["localMachineId"]),
        breakers_file: opt(&a["opts"]["breakersFile"]).map(std::path::Path::new),
    };
    match lifecycle_losses::count_losses(&database(a), a["now"].as_i64().unwrap_or(0), &opts, &Rules(&a["rules"])) {
        Ok(losses) => json!(losses),
        Err(e) => json!({ "error": e.to_string() }),
    }
}

struct Swept<'a> {
    a: &'a Value,
    killed: Vec<i64>,
}
impl run_leftovers::SweepDeps for Swept<'_> {
    fn table(&mut self) -> BTreeMap<i64, run_leftovers::ProcEntry> {
        numbered(&self.a["table"])
    }
    fn cwds(&mut self) -> BTreeMap<i64, String> {
        numbered(&self.a["cwds"])
    }
    fn kill(&mut self, pid: i64) {
        self.killed.push(pid);
    }
    fn describe(&mut self, pid: i64) -> String {
        s(&self.a["names"][pid.to_string()]).into()
    }
}

pub fn sweep(a: &Value) -> Value {
    let mut deps = Swept { a, killed: Vec::new() };
    let found = run_leftovers::sweep_run_leftovers(s(&a["worktree"]), &from::<Vec<i64>>(&a["spare"]), &from::<Vec<i64>>(&a["own"]), &mut deps);
    deps.killed.sort_unstable();
    json!({ "found": found, "killed": deps.killed })
}

struct NoFrames;
impl FramePort for NoFrames {
    fn broadcast(&self, _: Value) {}
}

/// One call on `command_runs`, after the notes of life already taken.
pub fn alive_runs(a: &Value) -> Value {
    let db = database(a);
    let mut runs = command_runs::CommandRuns::default();
    // Remembered notes are replayed on an empty database: only the memory matters.
    if let Ok(scratch) = Connection::open_in_memory() {
        let _ = scratch.execute_batch("CREATE TABLE command_runs (id TEXT, status TEXT, last_output_at TEXT)");
        for (id, at) in from::<Vec<(String, i64)>>(&a["noted"]) {
            runs.note_run_alive(&scratch, &id, at);
        }
    }
    let now = a["now"].as_i64().unwrap_or(0);
    let _ = NoFrames;
    runs.note_run_alive(&db, s(&a["id"]), now);
    Value::Null
}
