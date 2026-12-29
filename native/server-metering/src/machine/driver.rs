//! Operations of this area reachable from the parity test, with scripted fakes
//! in place of the ports. Never wired into the server.

use std::cell::RefCell;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_core::rusqlite::{Connection, OpenFlags};

use super::budget::*;
use super::budget_message::{machine_budget_message, MemoryNumbers};
use super::card_price::{CardPriceBoard, CardPriceTask, CardPrices, LiveMemory};
use super::fleet::{Fleet, PsRow};
use super::governor::{register_freezable_run, reset_freezable_runs, BudgetGovernor, FreezableRun, Signal};
use super::heat::HeatRow;
use super::job_quota::{compute_job_quota, job_quota_env, quota_shim_script, read_live_quota, JobQuota};
use super::limit_resume::{find_stopped_sessions, run_external_limit_resume, StoppedSession};
use super::ports::*;
use super::usage_ledger::{RetryWait, SessionLedger, SessionUsage, TaskSnapshot, TurnEnd, UsageLedger};
use super::util::lock;
use super::{disk, index_budget, node_token, quota_sweep, session_token};

fn parsed<T: serde::de::DeserializeOwned + Default>(value: &Value) -> T {
    serde_json::from_value(value.clone()).unwrap_or_default()
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}

fn number(value: &Value, key: &str) -> f64 {
    value[key].as_f64().unwrap_or(0.0)
}

fn numbers(value: &Value) -> Vec<f64> {
    parsed(value)
}

fn outcome<T: serde::Serialize>(result: Result<T, String>) -> Value {
    match result {
        Ok(value) => json!({ "value": value }),
        Err(error) => json!({ "error": error }),
    }
}

// ── Job quota ───────────────────────────────────────────────────────────────

struct FakeQuotaHost {
    /// The condition Bun builds for `ts.parent_session_key` and `t.id`.
    terminal_sql: String,
    cap: Option<f64>,
    home: String,
}

impl QuotaHost for FakeQuotaHost {
    fn read_task_weight(&self, stored: Option<&str>) -> Option<String> {
        stored.filter(|w| ["light", "medium", "heavy"].contains(w)).map(str::to_string)
    }
    fn concurrency_cap(&self, _db: &Connection) -> Option<f64> {
        self.cap
    }
    fn topic_session_key_matches_sql(&self, _column: &str, _topic_id: &str) -> String {
        self.terminal_sql.clone()
    }
    fn topics_home(&self) -> String {
        self.home.clone()
    }
    fn worktree_cargo_env(&self, _db: &Connection, session_key: &str) -> Vec<(String, String)> {
        vec![("CARGO_TARGET_DIR".into(), format!("/shared-target/{session_key}"))]
    }
}

fn quota(args: &Value) -> Result<Value, String> {
    let db = Connection::open_with_flags(text(args, "db"), OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| e.to_string())?;
    let host = Arc::new(FakeQuotaHost { terminal_sql: text(args, "terminalSql").into(), cap: args["cap"].as_f64(), home: text(args, "home").into() });
    let quota = JobQuota::new(host, text(args, "userHome")).with_root(Some(text(args, "root").into()), number(args, "cores"));
    let key = text(args, "key");
    let pairs = |env: &[(String, String)]| Value::Object(env.iter().map(|(k, v)| (k.clone(), json!(v))).collect());
    Ok(match text(args, "what") {
        "read" => json!({
            "binding": quota.dispatch_binding(&db, key),
            "count": quota.count_live_agents(&db),
            "live": quota.live_sessions(&db).into_iter().map(|(k, w)| json!({ "sessionKey": k, "weight": w })).collect::<Vec<_>>(),
            "env": quota.resolve_env(&db, key).map(|env| pairs(&env)),
        }),
        "apply" => {
            let mut env: Vec<(String, String)> = parsed::<HashMap<String, String>>(&args["env"]).into_iter().collect();
            env.sort();
            let jobs = quota.apply(&db, key, &mut env, text(args, "path"));
            json!({ "jobs": jobs, "env": pairs(&env), "live": read_live_quota(&quota.root(), key) })
        }
        "refresh" => json!({ "written": quota.refresh(&db, text(args, "path")) }),
        "gc" => json!({ "removed": quota.gc(&db, number(args, "now")) }),
        _ => Value::Null,
    })
}

// ── Governor ────────────────────────────────────────────────────────────────

#[derive(Default)]
struct Script {
    events: Vec<Value>,
    reading: Option<(f64, f64, Option<f64>)>,
    commands: Option<Vec<FreezableRun>>,
    /// The step's process table; `None`, every pid it names is busy.
    rows: Option<Vec<HeatRow>>,
    pids: Vec<i32>,
    now: f64,
    fail_signal: Vec<i32>,
    fail_record: Vec<String>,
}

struct FakeGovernorHost(Arc<Mutex<Script>>);

impl FakeGovernorHost {
    fn event(&self, event: Value) {
        lock(&self.0).events.push(event);
    }
}

impl GovernorHost for FakeGovernorHost {
    fn read(&self) -> Option<(f64, f64, Option<f64>)> {
        lock(&self.0).reading
    }
    fn signal_tree(&self, pid: i32, signal: Signal) -> Result<(), String> {
        if lock(&self.0).fail_signal.contains(&pid) {
            return Err("no".into());
        }
        self.event(json!(["signal", pid, signal.name()]));
        Ok(())
    }
    fn log(&self, message: &str) {
        self.event(json!(["log", message]));
    }
    fn note(&self, task_id: &str, note: &str) {
        self.event(json!(["note", task_id, note]));
    }
    fn load_table(&self) -> Option<(Vec<HeatRow>, String)> {
        let script = lock(&self.0);
        let busy = |pid: &i32| HeatRow { pid: i64::from(*pid), ppid: 1, pgid: 0, command: "busy".into(), cpu_pct: 100.0 };
        Some((script.rows.clone().unwrap_or_else(|| script.pids.iter().map(busy).collect()), String::new()))
    }
    fn agent_commands(&self) -> Option<Result<Vec<FreezableRun>, String>> {
        lock(&self.0).commands.clone().map(Ok)
    }
    fn record(&self, id: &str, pid: i32) -> Result<(), String> {
        if lock(&self.0).fail_record.iter().any(|f| f == id) {
            return Err("disk full".into());
        }
        self.event(json!(["record", id, pid]));
        Ok(())
    }
    fn release(&self, id: &str) {
        self.event(json!(["release", id]));
    }
    fn now_ms(&self) -> f64 {
        lock(&self.0).now
    }
}

fn run_of(value: &Value) -> FreezableRun {
    FreezableRun {
        id: text(value, "id").into(),
        pid: number(value, "pid") as i32,
        name: text(value, "name").into(),
        task_id: value["taskId"].as_str().map(str::to_string),
        started_at: number(value, "startedAt"),
        queued: value["queued"].as_bool().unwrap_or(false),
        ..FreezableRun::default()
    }
}

fn governor(args: &Value) -> Value {
    reset_freezable_runs();
    for run in args["runs"].as_array().into_iter().flatten() {
        let _ = register_freezable_run(run_of(run));
    }
    let script = Arc::new(Mutex::new(Script {
        fail_signal: parsed(&args["failSignal"]),
        fail_record: parsed(&args["failRecord"]),
        ..Script::default()
    }));
    let governor = BudgetGovernor::new(Arc::new(FakeGovernorHost(script.clone())));
    let mut out = Vec::new();
    for step in args["steps"].as_array().into_iter().flatten() {
        {
            let mut script = lock(&script);
            script.now = number(step, "now");
            script.reading = step["reading"].as_object().map(|r| {
                (r["used"].as_f64().unwrap_or(0.0), r["budget"].as_f64().unwrap_or(0.0), r.get("at").and_then(Value::as_f64))
            });
            script.commands = step["commands"].as_array().map(|list| list.iter().map(run_of).collect());
            let number_of = |v: &Value| v.as_i64().unwrap_or(0);
            script.rows = step["rows"].as_array().map(|list| {
                list.iter()
                    .map(|r| HeatRow { pid: number_of(&r["pid"]), ppid: number_of(&r["ppid"]), pgid: 0, command: text(r, "command").into(), cpu_pct: number(r, "cpuPct") })
                    .collect()
            });
            let named = args["runs"].as_array().into_iter().flatten().chain(step["commands"].as_array().into_iter().flatten());
            script.pids = named.map(|run| number(run, "pid") as i32).collect();
        }
        if step["thawAll"] == json!(true) {
            governor.thaw_all();
        } else {
            governor.sample_once();
        }
        let events = std::mem::take(&mut lock(&script).events);
        out.push(json!({ "events": events, "frozen": governor.frozen_ids() }));
    }
    reset_freezable_runs();
    Value::Array(out)
}

// ── Card prices ─────────────────────────────────────────────────────────────

struct FakeCardHost(Value);

impl FakeCardHost {
    fn of(&self, map: &str, key: &str) -> Option<f64> {
        self.0[map][key].as_f64()
    }
}

impl CardPriceHost for FakeCardHost {
    fn peaks(&self) -> Vec<f64> {
        numbers(&self.0["peaks"])
    }
    fn is_cli_runtime(&self) -> bool {
        self.0["cli"] == json!(true)
    }
    fn board(&self, project_id: &str) -> Option<CardPriceBoard> {
        self.0["boards"].get(project_id).map(parsed)
    }
    fn task_of(&self, task_id: &str) -> Option<CardPriceTask> {
        self.0["tasks"].get(task_id).map(parsed)
    }
    fn measured(&self, project_id: &str) -> Option<f64> {
        self.of("measured", project_id)
    }
    fn machine_measured(&self) -> Option<f64> {
        self.0["machine"].as_f64()
    }
    fn observed_gb(&self, task_id: &str) -> Option<f64> {
        self.of("observed", task_id)
    }
    fn live_gb(&self, task_id: &str) -> Option<LiveMemory> {
        serde_json::from_value(self.0["live"][task_id].clone()).ok()
    }
    fn burst_gb(&self, task_id: &str) -> Option<f64> {
        self.of("burst", task_id)
    }
    fn own_peak_gb(&self, task_id: &str) -> Option<f64> {
        self.of("own", task_id)
    }
    fn measured_peaks(&self) -> Vec<f64> {
        numbers(&self.0["measuredPeaks"])
    }
    fn remote_template(&self) -> String {
        String::new()
    }
    // The test board says in its checks what the real rules would compute.
    fn has_no_local_checks(&self, board: &CardPriceBoard, _template: &str) -> bool {
        board.review_checks.iter().all(|c| c["local"] != json!(true))
    }
    fn declared_elsewhere(&self, board: &CardPriceBoard, _template: &str) -> bool {
        board.review_checks.iter().any(|c| c["elsewhere"] == json!(true))
    }
    fn reservation_for_runtime(&self, cli: bool) -> f64 {
        number(&self.0["reservation"], if cli { "cli" } else { "native" })
    }
}

fn cards(args: &Value) -> Value {
    let prices = CardPrices(FakeCardHost(args["fixture"].clone()));
    let calls = args["calls"].as_array().cloned().unwrap_or_default();
    Value::Array(
        calls
            .iter()
            .map(|call| {
                let project = call["projectId"].as_str();
                let weight = call["dispatchWeight"].as_str();
                let launches: Vec<(String, f64)> = parsed(&call["launches"]);
                match text(call, "fn") {
                    "weightFor" => json!(prices.weight_for(project, weight)),
                    "priceFor" => json!(prices.price_for(project, weight)),
                    "reservedMemGB" => json!(prices.reserved_mem_gb(&launches, number(call, "now"))),
                    "reservationPerCard" => json!(prices.reservation_per_card(&launches, number(call, "now"))),
                    _ => Value::Null,
                }
            })
            .collect(),
    )
}

// ── Usage ledger ────────────────────────────────────────────────────────────

#[derive(Default)]
struct LedgerWorld {
    now: Value,
    events: RefCell<Vec<Value>>,
}

struct FakeLedgerHost(RefCell<LedgerWorld>);

impl FakeLedgerHost {
    fn event(&self, event: Value) {
        self.0.borrow().events.borrow_mut().push(event);
    }
    fn get(&self, map: &str, key: &str) -> Option<Value> {
        self.0.borrow().now[map].get(key).cloned()
    }
}

impl UsageLedgerHost for FakeLedgerHost {
    fn session_usage(&self, session_key: &str) -> Option<SessionUsage> {
        self.get("usage", session_key).and_then(|v| serde_json::from_value(v).ok())
    }
    fn task(&self, task_id: &str) -> Option<TaskSnapshot> {
        self.get("tasks", task_id).map(|v| parsed(&v))
    }
    fn book_session_cost(&self, ledger: &mut SessionLedger, reading: &SessionUsage) {
        let cents = |usage: &SessionUsage| usage.rest.get("costCents").and_then(Value::as_f64).unwrap_or(0.0);
        ledger.cost_cents = ledger.cost_cents.max(cents(reading) - cents(&ledger.offset));
    }
    fn raise_agent_usage(&self, task_id: &str, tokens: f64, cache_read: f64, cost_cents: f64, unpriced: f64) -> Result<(), String> {
        self.event(json!(["raise", task_id, tokens, cache_read, cost_cents, unpriced]));
        Ok(())
    }
    fn record_agent_ms(&self, task_id: &str, add_ms: f64) -> Result<(), String> {
        self.event(json!(["ms", task_id, add_ms]));
        Ok(())
    }
    fn framing_mark(&self, task_id: &str) -> Option<(String, bool, f64)> {
        self.get("marks", task_id).and_then(|m| Some((m["text"].as_str()?.into(), m["priorityAuto"].as_bool()?, m["marks"].as_f64()?)))
    }
    fn session_activity(&self, session_key: &str) -> Option<(String, Value, f64)> {
        self.get("activity", session_key).map(|a| (text(&a, "name").into(), a["input"].clone(), number(&a, "since")))
    }
    fn summarize_tool_input(&self, name: &str, input: &Value) -> Option<String> {
        input.as_str().map(|s| format!("{name}:{s}"))
    }
    fn describe_turn_end(&self, end: &TurnEnd) -> String {
        format!("ended {}", end.rest.get("kind").and_then(Value::as_str).unwrap_or(""))
    }
    fn broadcast(&self, frame: Value) {
        self.event(json!(["broadcast", frame]));
    }
    fn admission_block(&self) -> Option<(String, String)> {
        let block = self.0.borrow().now["admission"].clone();
        block.is_object().then(|| (text(&block, "kind").into(), text(&block, "reason").into()))
    }
    fn day_spend_block_sentence(&self) -> Option<String> {
        self.0.borrow().now["day"].as_str().map(|d| format!("day {d}"))
    }
    fn pressure_block(&self) -> Option<String> {
        self.0.borrow().now["pressure"].as_str().map(str::to_string)
    }
    fn queue_chip(&self, task_id: &str) {
        self.event(json!(["chip", task_id]));
    }
    fn add_wait_comment(&self, task_id: &str, content: &str) -> Result<(), String> {
        self.event(json!(["comment", task_id, content]));
        Ok(())
    }
    fn now_ms(&self) -> f64 {
        number(&self.0.borrow().now, "now")
    }
}

fn ledger(args: &Value) -> Value {
    let mut ledger = UsageLedger::new(FakeLedgerHost(RefCell::default()));
    let mut out = Vec::new();
    for step in args["steps"].as_array().into_iter().flatten() {
        ledger.host.0.borrow_mut().now = step["world"].clone();
        let task_id = text(step, "taskId");
        let key = text(step, "sessionKey");
        let model = step["model"].as_str();
        let task = || ledger.host.task(task_id).unwrap_or_default();
        let answer = match text(step, "fn") {
            "anchor" => {
                let reading = ledger.anchor(task_id, key, model);
                reading.map(|r| json!(r.billable_tokens)).unwrap_or(Value::Null)
            }
            "book" => {
                ledger.book_floor(task_id, key, model);
                Value::Null
            }
            "ms" => {
                ledger.record_turn_ms(task_id, number(step, "t0"));
                Value::Null
            }
            "start" => {
                let task = task();
                let usage0 = ledger.host.session_usage(key);
                ledger.start_live_turn(&task, key, number(step, "t0"), usage0, model.map(str::to_string));
                Value::Null
            }
            "tick" => {
                ledger.broadcast_live();
                Value::Null
            }
            "end" => {
                ledger.end_live_turn(task_id);
                Value::Null
            }
            "retry" => {
                let task = task();
                if let Ok(wait) = serde_json::from_value::<RetryWait>(step["wait"].clone()) {
                    ledger.broadcast_retry_wait(&task, &wait, &parsed(&step["wait"]["end"]));
                }
                Value::Null
            }
            "forget" => {
                ledger.forget(task_id);
                Value::Null
            }
            "block" => {
                let block = ledger.current_machine_block();
                if let Some((key, reason)) = &block {
                    ledger.note_machine_block(task_id, key, reason);
                }
                block.map(|(key, reason)| json!({ "key": key, "reason": reason })).unwrap_or(Value::Null)
            }
            _ => Value::Null,
        };
        let events = std::mem::take(&mut *ledger.host.0.borrow().events.borrow_mut());
        out.push(json!({ "events": events, "answer": answer }));
    }
    Value::Array(out)
}

// ── Limit resume ────────────────────────────────────────────────────────────

struct FakeLimitHost {
    /// Text of a limit message to the reset instant Bun computes for it.
    resets: Value,
    refuse: Vec<String>,
    logs: Mutex<Vec<String>>,
}

impl LimitResumeHost for FakeLimitHost {
    fn usage_limit_until(&self, message: &str, _now: f64) -> Option<f64> {
        self.resets[message].as_f64()
    }
    fn resume(&self, session: &StoppedSession) -> bool {
        !self.refuse.contains(&session.session_id)
    }
    fn log(&self, message: &str) {
        lock(&self.logs).push(message.into());
    }
}

fn limit(args: &Value) -> Value {
    let host = FakeLimitHost { resets: args["resets"].clone(), refuse: parsed(&args["refuse"]), logs: Mutex::default() };
    let dir = Path::new(text(args, "dir"));
    let now = number(args, "now");
    if text(args, "what") == "find" {
        return json!(find_stopped_sessions(dir, now, &host));
    }
    let known: Vec<String> = parsed(&args["known"]);
    let state = text(args, "state");
    let result = run_external_limit_resume(dir, &known, Path::new(state), now, &host);
    let written = std::fs::read_to_string(state).ok();
    let logs = lock(&host.logs).clone();
    json!({ "resumed": result.as_ref().ok(), "failed": result.is_err(), "state": written, "logs": logs })
}

// ── Quota sweep ─────────────────────────────────────────────────────────────

#[derive(Default)]
struct SweepWorld {
    round: Value,
    events: Vec<Value>,
}

#[derive(Default)]
struct FakeSweepHost(Mutex<SweepWorld>);

impl FakeSweepHost {
    fn event(&self, event: Value) {
        lock(&self.0).events.push(event);
    }
    fn round(&self) -> Value {
        lock(&self.0).round.clone()
    }
}

impl QuotaSweepHost for FakeSweepHost {
    fn project_rows(&self, _db: &Connection, _now: f64) -> Result<Option<Vec<quota_sweep::ProjectRow>>, String> {
        let round = self.round();
        if let Some(error) = round["error"].as_str() {
            return Err(error.into());
        }
        Ok(serde_json::from_value(round["rows"].clone()).ok())
    }
    fn note_agent_home(&self, project_id: &str, path: Option<&str>) {
        self.event(json!(["note", project_id, path]));
    }
    fn reconcile_pause(&self, _db: &Connection, project_id: &str, points: Option<f64>, _now: f64) -> Result<Option<quota_sweep::PauseChange>, String> {
        self.event(json!(["reconcile", project_id, points]));
        match self.round()["changes"][project_id].as_str() {
            Some("opened") => Ok(Some(quota_sweep::PauseChange::Opened)),
            Some("closed") => Ok(Some(quota_sweep::PauseChange::Closed)),
            Some("throw") => Err("broken".into()),
            _ => Ok(None),
        }
    }
    fn is_paused(&self, _db: &Connection, project_id: &str) -> Result<bool, String> {
        Ok(self.round()["paused"].as_array().is_some_and(|p| p.iter().any(|id| id == project_id)))
    }
    fn log(&self, message: &str) {
        self.event(json!(["log", message]));
    }
    fn pause_info(&self, _project_id: &str, points: Option<f64>) -> Value {
        json!({ "points24h": points })
    }
    fn broadcast(&self, frame: Value) {
        self.event(json!(["broadcast", frame["projectId"]]));
    }
    fn announce_opened(&self, project_id: &str, points: Option<f64>) -> Option<String> {
        self.event(json!(["opened", project_id, points]));
        None
    }
    fn deliver_pause_to_owner(&self, _project_id: &str, _title: &str, _text: &str) -> bool {
        true
    }
    fn record_notice(&self, _key: &str, _cycle: &str, _title: &str, _body: &str) {}
    fn resumed(&self, project_id: &str) {
        self.event(json!(["closed", project_id]));
    }
}

fn sweep(args: &Value) -> Result<Value, String> {
    let db = Connection::open_with_flags(text(args, "db"), OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| e.to_string())?;
    let host = Arc::new(FakeSweepHost::default());
    let sweep = quota_sweep::QuotaSweep::new(host.clone());
    let mut out = Vec::new();
    for round in args["rounds"].as_array().into_iter().flatten() {
        lock(&host.0).round = round.clone();
        sweep.run(&db, 1000.0);
        out.push(Value::Array(std::mem::take(&mut lock(&host.0).events)));
    }
    Ok(Value::Array(out))
}

// ── Fleet ───────────────────────────────────────────────────────────────────

/// A summary simple enough to be written twice; the real one is not this area's.
struct FakeFleetHost {
    world: Arc<Mutex<Value>>,
}

impl FleetHost for FakeFleetHost {
    fn parse_ps_rows(&self, _text: &str) -> Vec<PsRow> {
        Vec::new()
    }
    fn summarize(&self, input: FleetSummaryInput<'_>) -> Value {
        let cpu: f64 = input.rows.iter().map(|r| input.instant_cpu.and_then(|f| f(r)).unwrap_or(r.cpu)).fold(0.0, |a, b| a + b);
        let sessions: Vec<Value> = input.sessions;
        json!({
            "processCount": input.rows.len(), "memoryMB": input.rows.len() * 100, "cpuPercent": cpu / input.cores, "cpuCores": input.cores,
            "roots": input.roots.iter().map(|(kind, pid)| json!({ "kind": kind, "pid": pid })).collect::<Vec<_>>(),
            "sessions": sessions, "scriptsMB": 512, "scriptsCpuPercent": input.scripts.len() * 2, "otherCpuPercent": 1,
            "otherByProject": input.project_paths.iter().map(|p| json!({ "projectPath": p, "processCount": 1, "memoryMB": 5, "cpuPercent": 10 })).collect::<Vec<_>>(),
        })
    }
    fn machine_cores(&self) -> f64 {
        8.0
    }
    fn machine_cpu_percent(&self) -> Option<f64> {
        lock(&self.world)["machine"].as_f64()
    }
}

fn fleet(args: &Value) -> Value {
    let world = Arc::new(Mutex::new(Value::Null));
    let tables: Arc<Mutex<Vec<Value>>> = Arc::default();
    let (take, clock, children) = (tables.clone(), world.clone(), world.clone());
    let fleet = Arc::new(
        Fleet::new(Arc::new(FakeFleetHost { world: world.clone() })).with_sources(
            move || {
                let mut list = lock(&take);
                if list.is_empty() {
                    return Err("no table".into());
                }
                let table = list.remove(0);
                Ok(parsed(&table))
            },
            move || number(&lock(&clock), "now"),
            move || lock(&children)["children"].as_f64(),
            args["pid"].as_i64().unwrap_or(0),
        ),
    );
    for socket in args["sockets"].as_array().into_iter().flatten() {
        fleet.register_socket(text(socket, "kind"), text(socket, "path"));
    }
    let sessions = args["sessions"].as_array().cloned().unwrap_or_default();
    fleet.register_session_source(move || sessions.clone());
    let projects: Vec<String> = parsed(&args["projects"]);
    fleet.register_project_source(move || projects.clone());
    let mut out = Vec::new();
    for step in args["steps"].as_array().into_iter().flatten() {
        *lock(&world) = step.clone();
        *lock(&tables) = step["tables"].as_array().cloned().unwrap_or_default();
        let usage = fleet.usage();
        // Bun starts a real `ps` when asked for the load with no cache.
        let load = if step["load"] == json!(true) { fleet.load() } else { None };
        out.push(json!({ "usage": usage, "load": load, "units": fleet.session_core_units() }));
    }
    Value::Array(out)
}

/// `None`: the operation is not one of this area.
pub fn call(op: &str, args: &Value) -> Option<Value> {
    let op = op.strip_prefix("machine.")?;
    let home = || Path::new(text(args, "home"));
    let io = |e: std::io::Error| e.to_string();
    Some(match op {
        "share" => json!(budget_share(args["setting"].as_f64())),
        "budget" => json!(machine_budget(&parsed(&args["sample"]), number(args, "share"))),
        "verdict" => {
            let verdict = admission_verdict(&parsed(&args["sample"]), number(args, "share"), parsed(&args["cost"]), args["previous"] == "holding");
            let mem: Option<MemoryNumbers> = serde_json::from_value(args["mem"].clone()).ok();
            json!({ "message": machine_budget_message(&verdict, number(args, "share"), mem.as_ref()), "verdict": verdict })
        }
        "cost" => json!([estimated_agent_cost(&numbers(&args["list"])), estimated_agent_mem_cost(&numbers(&args["list"]))]),
        "reserved" => json!(reserved_cost(&numbers(&args["at"]), parsed(&args["cost"]), number(args, "now"))),
        "freeze" => {
            let targets: Vec<FreezeTarget> = serde_json::from_value(args["input"]["targets"].clone()).unwrap_or_default();
            let input = &args["input"];
            json!(freeze_plan(number(input, "used"), number(input, "budget"), &targets, input["at"].as_f64(), &parsed(&args["state"])))
        }
        "disk.config" => {
            let env: HashMap<String, String> = parsed(&args["env"]);
            json!(disk::disk_budget_config(|name| env.get(name).cloned(), &parsed::<Vec<String>>(&args["names"])))
        }
        "disk.eval" => {
            let folders: Vec<disk::DiskBudgetFolder> = serde_json::from_value(args["folders"].clone()).unwrap_or_default();
            let config = serde_json::from_value(args["config"].clone())
                .unwrap_or_else(|_| disk::disk_budget_config(|_| None, &[]));
            let previous: HashMap<String, disk::DiskBudgetSample> = parsed(&args["previous"]);
            json!(disk::evaluate_disk_budget(number(args, "db"), &folders, &config, &previous, number(args, "now")))
        }
        "index" => {
            let index = serde_json::from_value(args["index"].clone()).ok();
            json!([index_budget::index_usage_percent(index), index_budget::index_near_limit(index)])
        }
        "token.mint" => outcome(session_token::mint_session_token(home(), text(args, "key")).map_err(io)),
        "token.issue" => outcome(session_token::issue_session_token_file(home(), text(args, "key")).map_err(io)),
        "token.read" => json!(session_token::read_session_token(home(), text(args, "key"))),
        "token.path" => json!(session_token::session_token_path(home(), text(args, "key"))),
        "token.proof" => outcome(
            session_token::session_proof(args["presented"].as_str(), home(), text(args, "key")).map(|p| p.as_str()).map_err(io),
        ),
        "token.headers" => {
            let headers = session_token::session_headers(text(args, "token"), text(args, "key"));
            Value::Object(headers.into_iter().map(|(name, value)| (name.to_string(), json!(value))).collect())
        }
        "token.claimed" => json!(session_token::claimed_session_key(args["raw"].as_str())),
        "node" => {
            let (dir, machine, capability, token) = (text(args, "dir"), text(args, "machine"), text(args, "capability"), text(args, "token"));
            match text(args, "what") {
                "read" => outcome(node_token::read_node_token(dir, machine)),
                "write" => outcome(node_token::write_node_token(dir, machine, token)),
                "readDelegated" => outcome(node_token::read_delegated_node_token(dir, machine, capability)),
                "writeDelegated" => outcome(node_token::write_delegated_node_token(dir, machine, capability, token)),
                "removeDelegated" => outcome(node_token::remove_delegated_node_token(dir, machine, capability)),
                _ => Value::Null,
            }
        }
        "quota.compute" => {
            let jobs = compute_job_quota(number(args, "cores"), number(args, "cap"), args["weight"].as_str(), args["peers"].as_f64());
            json!({ "jobs": jobs, "env": job_quota_env(jobs).into_iter().collect::<HashMap<_, _>>() })
        }
        "quota.shim" => json!(quota_shim_script(text(args, "file"), text(args, "real"))),
        "quota" => quota(args).unwrap_or_else(|error| json!({ "error": error })),
        "governor" => governor(args),
        "cards" => cards(args),
        "ledger" => ledger(args),
        "limit" => limit(args),
        "sweep" => sweep(args).unwrap_or_else(|error| json!({ "error": error })),
        "fleet" => fleet(args),
        _ => return None,
    })
}
