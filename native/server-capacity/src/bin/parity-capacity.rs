//! Answers `parity-capacity.test.ts`: one JSON question per line, one answer.
//! Not a server.

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_capacity::api::*;
use topics_server_capacity::capacity::testing::{Machine, Rules};
use topics_server_capacity::capacity::num;
use topics_server_capacity::ports::*;
use topics_server_core::js::stringify;
use topics_server_core::rusqlite::{Connection, Error as SqlError};

type Answer = Result<Value, String>;

fn number(v: &Value) -> Option<f64> {
    match v.as_str() {
        Some("NaN") => Some(f64::NAN),
        Some("Infinity") => Some(f64::INFINITY),
        _ => v.as_f64(),
    }
}

fn need(v: &Value) -> f64 {
    number(v).unwrap_or(0.0)
}

fn numbers(v: &Value) -> Vec<f64> {
    list(v).iter().filter_map(number).collect()
}

fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

fn text(v: &Value) -> Option<String> {
    v.as_str().map(str::to_string)
}

fn word(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}

fn yes(v: &Value) -> bool {
    v.as_bool().unwrap_or(false)
}

fn wire(v: impl serde::Serialize) -> Answer {
    serde_json::to_value(v).map_err(|e| e.to_string())
}

/// `null` is what the probe says, `"throw"` a probe that fails.
fn probed<T>(v: &Value, read: impl FnOnce(&Value) -> T) -> Result<Option<T>, PortError> {
    match v.as_str() {
        Some("throw") => Err("probe failed".into()),
        _ => Ok((!v.is_null()).then(|| read(v))),
    }
}

fn held(v: &Value) -> HeldMemory {
    HeldMemory { measurable: yes(&v["measurable"]), latest_gb: number(&v["latestGB"]), held_gb: number(&v["heldGB"]), covered_ms: need(&v["coveredMs"]) }
}

fn hold(v: &Value) -> MemoryFloorHold {
    MemoryFloorHold {
        card_gb: need(&v["cardGB"]),
        reserved_gb: need(&v["reservedGB"]),
        reserved_cards: need(&v["reservedCards"]),
        spending_here: yes(&v["spendingHere"]),
        our_work_running: yes(&v["ourWorkRunning"]),
        floor_gb: number(&v["floorGB"]),
    }
}

struct Round<'a>(&'a Value);

impl ResourceBlockSource for Round<'_> {
    fn worktrees_path(&self) -> String {
        "/w".into()
    }
    fn held_memory(&self) -> Result<HeldMemory, PortError> {
        probed(&self.0["memory"], held)?.ok_or_else(|| "no reading".into())
    }
    fn is_cli_runtime(&self) -> bool {
        yes(&self.0["processes"])
    }
    fn free_disk_gb(&self, _path: &str) -> Option<f64> {
        number(&self.0["disk"])
    }
    fn disk_floor_gb(&self) -> f64 {
        need(&self.0["diskFloor"])
    }
    fn memory_owners(&self) -> Vec<MemoryFamily> {
        list(&self.0["foreign"]).iter().map(|f| MemoryFamily { name: word(&f["name"]).into(), gb: need(&f["gb"]), procs: 1 }).collect()
    }
    fn memory_pressure(&self) -> Result<Option<PressureVerdict>, PortError> {
        let cause = |v: &Value| match word(&v["cause"]) {
            "swap" => PressureCause::Swap,
            "compressor" => PressureCause::Compressor,
            _ => PressureCause::Pressure,
        };
        probed(&self.0["pressure"], |v| PressureVerdict { cause: cause(v), reason: word(&v["reason"]).into() })
    }
}

fn fleet(v: &Value) -> FleetReading {
    FleetReading {
        core_units: need(&v["coreUnits"]),
        scripts_core_units: need(&v["scriptsCoreUnits"]),
        other_core_units: number(&v["otherCoreUnits"]),
        other_by_project: list(&v["otherByProject"])
            .iter()
            .map(|p| ProjectLoad {
                project_path: word(&p["projectPath"]).into(),
                process_count: need(&p["processCount"]),
                memory_mb: need(&p["memoryMB"]),
                core_units: need(&p["coreUnits"]),
            })
            .collect(),
        mem_gb: need(&v["memGB"]),
        at: number(&v["at"]),
    }
}

/// One reading of a server just started. The window over several is `smooth`.
fn capacity(q: &Value) -> Answer {
    let machine = Machine {
        platform: "darwin",
        cores: need(&q["cores"]),
        total_mem_bytes: need(&q["totalMem"]),
        load1: need(&q["load1"]),
        fleet: Mutex::new(probed(&q["fleet"], fleet).transpose()),
        session_cores: numbers(&q["sessionCores"]),
        card_peaks: numbers(&q["cardPeaks"]),
        cpu: match probed(&q["cpu"], need) {
            Ok(cpu) => cpu.map(Ok),
            Err(error) => Some(Err(error)),
        },
        ..Machine::default()
    };
    let meter = CapacityMeter::new(Arc::new(machine), Arc::new(Rules));
    let avail = q["avail"].clone();
    meter.set_available_mem_reader(Some(Box::new(move || probed(&avail, need))));
    let knob = BudgetKnob { share: need(&q["share"]), frozen: need(&q["frozen"]), swap_frozen: need(&q["swapFrozen"]), resources: yes(&q["resources"]) };
    let (running, share) = (need(&q["running"]), need(&q["share"]));
    let reading = meter.compute(running, yes(&q["processes"]), &knob);
    let governor = q["fleet"].is_object().then(|| meter.governor_read(&fleet(&q["fleet"]), share, None, reading.cores, need(&q["totalMem"]) / 1e9, running));
    Ok(json!({ "reading": wire(reading)?, "governor": wire(governor)? }))
}

fn smooth(q: &Value) -> Answer {
    let mut load = OtherLoad::default();
    let steps = list(&q["steps"]).iter();
    Ok(steps.map(|s| json!([load.smooth(number(&s["other"]), need(&s["now"]), number(&s["at"])), load.samples.len()])).collect())
}

/// What SQLite said, without the query rusqlite adds.
fn sql_message(error: &SqlError) -> String {
    match error {
        SqlError::SqliteFailure(_, Some(message)) => message.clone(),
        SqlError::SqlInputError { msg, .. } => msg.clone(),
        other => other.to_string(),
    }
}

fn settings(q: &Value) -> Answer {
    let db = Connection::open_in_memory().map_err(|e| e.to_string())?;
    db.execute_batch(word(&q["sql"])).map_err(|e| e.to_string())?;
    let cap = match read_global_cap(&db, &Rules) {
        Ok(cap) => wire(cap)?,
        Err(error) => json!({ "error": sql_message(&error) }),
    };
    Ok(json!({ "cap": cap, "spend": wire(read_spend_caps(&db))?, "checksFloor": read_checks_mem_floor_gb(&db, &Rules) }))
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Default)]
struct Scale {
    now: Mutex<f64>,
    checks: Mutex<HashMap<String, Value>>,
    live: Mutex<HashMap<String, Value>>,
    saved: Mutex<Vec<String>>,
}

struct Weighed(Arc<Scale>, Option<String>);

impl CardWeightSource for Weighed {
    fn now_ms(&self) -> f64 {
        *lock(&self.0.now)
    }
    fn check_peak_gb(&self, id: &str) -> Result<Option<f64>, PortError> {
        probed(lock(&self.0.checks).get(id).unwrap_or(&Value::Null), need)
    }
    fn live_peak_gb(&self, id: &str, min: u32) -> Result<Option<f64>, PortError> {
        // The peak is an entry [gigabytes, readings]: too few readings are none.
        let live = lock(&self.0.live);
        let entry = live.get(id).unwrap_or(&Value::Null);
        Ok(number(&entry[0]).filter(|_| need(&entry[1]) >= f64::from(min)))
    }
    fn warn(&self, _message: &str, _error: &str) {}
}

impl CardWeightStore for Weighed {
    fn load(&self) -> Option<String> {
        self.1.clone()
    }
    fn save(&self, text: &str) -> std::io::Result<()> {
        lock(&self.0.saved).push(text.to_string());
        Ok(())
    }
}

fn weights(q: &Value) -> Answer {
    let scale = Arc::new(Scale::default());
    let mut meter = CardWeightMeter::new(Box::new(Weighed(scale.clone(), None)), Some(Box::new(Weighed(scale.clone(), text(&q["saved"])))));
    let mut answers = Vec::new();
    for step in list(&q["steps"]) {
        *lock(&scale.now) = need(&step["now"]);
        let id = word(&step["id"]);
        match word(&step["do"]) {
            "sample" => {
                let turns: Vec<WeighedTurn> =
                    list(&step["turns"]).iter().map(|t| WeighedTurn { task_id: word(&t["taskId"]).into(), project_id: word(&t["projectId"]).into() }).collect();
                meter.sample(number(&step["tree"]), &turns);
            }
            "finish" => meter.finish(id),
            "check" => {
                lock(&scale.checks).insert(id.into(), step["gb"].clone());
            }
            "live" => {
                lock(&scale.live).insert(id.into(), step["peak"].clone());
            }
            "price" => answers.push(json!(meter.measured_gb(step["board"].as_str()))),
            _ => answers.push(json!(meter.machine_measured_gb())),
        }
    }
    Ok(json!({ "answers": answers, "saved": *lock(&scale.saved) }))
}

struct Table {
    world: Mutex<Value>,
    calls: Mutex<Vec<Value>>,
    q: Value,
}

impl Table {
    fn at(&self, key: &str) -> Value {
        lock(&self.world)[key].clone()
    }
    fn call(&self, what: Value) {
        lock(&self.calls).push(what);
    }
}

fn reserved_task(v: &Value) -> ReservedTask {
    ReservedTask { id: word(&v["id"]).into(), project_id: word(&v["projectId"]).into(), status: word(&v["status"]).into(), dispatch_weight: text(&v["dispatchWeight"]) }
}

impl ReservationSource for Table {
    fn persists(&self) -> bool {
        !yes(&self.q["noAttempts"])
    }
    fn set_reservation(&self, id: &str, gb: Option<f64>) -> Result<(), PortError> {
        self.call(json!(["set", id, gb]));
        if yes(&self.at("writeFails")) {
            return Err("locked".into());
        }
        Ok(())
    }
    fn reservation(&self, _id: &str) -> Result<Option<f64>, PortError> {
        probed(&self.at("persisted"), need)
    }
    fn reserved_task_ids(&self) -> Result<Vec<String>, PortError> {
        Ok(probed(&self.at("tableIds"), |v| list(v).iter().filter_map(text).collect())?.unwrap_or_default())
    }
    fn task(&self, id: &str) -> Result<Option<ReservedTask>, PortError> {
        probed(&self.at("tasks")[id], reserved_task)
    }
    fn check_commands(&self, _project: &str) -> Result<Vec<String>, PortError> {
        Ok(probed(&self.at("commands"), |v| list(v).iter().filter_map(text).collect())?.unwrap_or_default())
    }
    fn remote_template(&self) -> String {
        word(&self.q["template"]).into()
    }
    fn in_flight(&self, id: &str) -> bool {
        list(&self.at("inFlight")).iter().any(|v| v == id)
    }
    fn local_memory_seat_taken(&self) -> bool {
        yes(&self.at("seatTaken"))
    }
    fn held_memory(&self) -> Result<Option<HeldMemory>, PortError> {
        probed(&self.at("held"), held)
    }
    fn is_cli_runtime(&self) -> bool {
        yes(&self.at("cli"))
    }
    fn comments(&self, _id: &str) -> Result<Vec<String>, PortError> {
        let calls = lock(&self.calls);
        Ok(calls.iter().filter(|c| c[0] == "comment").filter_map(|c| text(&c[2])).collect())
    }
    fn add_service_comment(&self, id: &str, content: &str) -> Result<(), PortError> {
        if yes(&self.at("writeFails")) {
            return Err("locked".into());
        }
        self.call(json!(["comment", id, content]));
        Ok(())
    }
    fn log(&self, message: &str, _error: &str) {
        self.call(json!(["log", message]));
    }
}

fn reservations(q: &Value) -> Answer {
    let table = Arc::new(Table { world: Mutex::new(Value::Null), calls: Mutex::default(), q: q.clone() });
    let ledger: Arc<Mutex<NoCheckLedger>> = Arc::default();
    let manager = NoCheckReservations::new(ledger.clone(), table.clone(), Arc::new(Rules));
    let mut answers = Vec::new();
    for step in list(&q["steps"]) {
        *lock(&table.world) = step["world"].clone();
        let id = word(&step["id"]);
        answers.push(match word(&step["do"]) {
            "reserve" => json!(lock(&ledger).reserve(id, need(&step["gb"]))),
            "for" => json!(manager.reservation_for(&reserved_task(&step["task"]))),
            "restore" => json!(manager.restore(&reserved_task(&step["task"]))),
            "invalid" => json!(manager.release_invalid()),
            "inactive" => json!(manager.release_inactive()),
            "clear" => json!(manager.clear(id)),
            _ => json!(manager.note_start(id, word(&step["attempt"]), need(&step["gb"]))?),
        });
        let ledger = lock(&ledger);
        answers.push(json!([ledger.task_ids(), ledger.reservation_gb(), ledger.has(id)]));
    }
    let calls = lock(&table.calls).clone();
    Ok(json!({ "answers": answers, "calls": calls }))
}

fn signal(q: &Value) -> Answer {
    let signal = BlockSignal::default();
    let block = |b: DispatchBlock| json!({ "kind": b.kind, "reason": b.reason });
    let answers = list(&q["steps"]).iter().map(|s| {
        let [floor, spend, pressure, plan] = ["floor", "spend", "pressure", "plan"].map(|key| s[key].as_str());
        // The recording is about which block speaks; the words it then keeps are tested apart.
        signal.forget_said();
        let said = signal.publish(floor, spend, pressure, plan);
        json!([said, signal.block().map(block)])
    });
    Ok(answers.collect())
}

struct Row(Mutex<Value>);

impl DispatchDefaultsStore for Row {
    fn defaults(&self) -> Result<DispatchDefaults, PortError> {
        Ok(DispatchDefaults { dispatch_model: "auto".into(), dispatch_fallback_order: None })
    }
    fn update(&self, patch: DispatchDefaultsPatch) -> Result<(), PortError> {
        *lock(&self.0) = wire(patch)?;
        Ok(())
    }
}

fn defaults(q: &Value) -> Answer {
    let row = Row(Mutex::new(Value::Null));
    let has = has_dispatch_default_patch(&q["body"]);
    if has {
        apply_dispatch_default_patch(&row, &q["body"])?;
    }
    let written = lock(&row.0).clone();
    Ok(json!([has, written]))
}

fn probe(q: &Value) -> Answer {
    let platform = if q["platform"] == "linux" { "linux" } else if q["platform"] == "darwin" { "darwin" } else { "win32" };
    let machine = Machine {
        platform,
        load1: need(&q["load1"]),
        linux_mb: number(&q["linuxMb"]),
        vm_stat: text(&q["vm"]),
        swap: text(&q["swap"]),
        level: text(&q["level"]),
        ..Machine::default()
    };
    let available = available_mem_gb(&machine);
    let runtime = tokio::runtime::Builder::new_current_thread().build().map_err(|e| e.to_string())?;
    let sample = runtime.block_on(probe_vm(Arc::new(machine), &Rules)).map(|s| {
        json!({
            "availGB": s.avail_gb, "swapins": s.swapins, "compressorPages": s.compressor_pages, "pageSize": s.page_size, "swapUsedMB": s.swap_used_mb,
            "swapTotalMB": s.swap_total_mb, "pressureLevel": s.pressure_level, "freeMB": s.free_mb, "load1": s.load1,
        })
    });
    Ok(json!({ "available": available, "sample": sample, "measurable": local_memory_measurable(platform) }))
}

fn plan(q: &Value) -> Answer {
    let kind = work_kind_of(q["weight"].as_str(), yes(&q["native"]));
    Ok(json!([wire(kind)?, predict_card_mb(kind, number(&q["peak"]))]))
}

fn dispatch_hold(q: &Value) -> Answer {
    let hold = DispatchHold::default();
    let steps = list(&q["steps"]).iter();
    Ok(steps.map(|s| json!([hold.hold(need(&s["ms"]), need(&s["now"])), hold.held(need(&s["then"]))])).collect())
}

fn check_queue(q: &Value) -> Answer {
    let runs: Vec<CheckRun> = list(&q["runs"]).iter().map(|r| CheckRun { task_id: text(&r["taskId"]), queued: yes(&r["queued"]) }).collect();
    let held: Vec<Option<String>> = list(&q["held"]).iter().map(|h| text(&h["taskId"])).collect();
    wire(check_queue_snapshot(|id| number(&q["peaks"][id]), &runs, &held))
}

fn constants() -> Answer {
    Ok(json!({
        "MEM_WINDOW_MS": MEM_WINDOW_MS, "BUDGET_SHARE_MIN": BUDGET_SHARE_MIN, "BUDGET_SHARE_MAX": BUDGET_SHARE_MAX, "BUDGET_SHARE_DEFAULT": BUDGET_SHARE_DEFAULT,
        "AGENT_COST_FLOOR_MEM_GB": AGENT_COST_FLOOR_MEM_GB, "AGENT_COST_CEILING_MEM_GB": AGENT_COST_CEILING_MEM_GB,
        "CHECKS_MEM_FLOOR_DEFAULT_GB": CHECKS_MEM_FLOOR_DEFAULT_GB, "FALLBACK_ENGINES": FALLBACK_ENGINES, "HEAVY_QUEUE_ENV": HEAVY_QUEUE_ENV,
        "DISPATCH_MEM_FLOOR_GB": DISPATCH_MEM_FLOOR_GB, "DISPATCH_MEM_FLOOR_NATIVE_GB": DISPATCH_MEM_FLOOR_NATIVE_GB,
        "GB_PER_AGENT_CLI": GB_PER_AGENT_CLI, "GB_PER_AGENT_NATIVE": GB_PER_AGENT_NATIVE, "CLI_AGENT_PEAK_GB": CLI_AGENT_PEAK_GB,
        "NATIVE_NO_LOCAL_CHECK_RESERVATION_GB": NATIVE_NO_LOCAL_CHECK_RESERVATION_GB, "NATIVE_CHILD_PRICE_GB": NATIVE_CHILD_PRICE_GB,
        "NATIVE_CHILD_FLOOR_GB": NATIVE_CHILD_FLOOR_GB, "OTHER_WINDOW_MS": OTHER_WINDOW_MS, "VM_STAT_BIN": VM_STAT_BIN, "SYSCTL_BIN": SYSCTL_BIN,
        "STEAL_AFTER_MS": STEAL_AFTER_MS, "STEAL_SKIP_MS": STEAL_SKIP_MS, "MIN_MEASURED_MB": MIN_MEASURED_MB, "DISPATCH_HOLD_MAX_MS": DISPATCH_HOLD_MAX_MS,
        "NO_LOCAL_CHECK_EMERGENCY_FLOOR_GB": NO_LOCAL_CHECK_EMERGENCY_FLOOR_GB,
    }))
}

fn answer(q: &Value) -> Answer {
    match word(&q["ask"]) {
        "constants" => constants(),
        "fixed" => Ok(numbers(&q["values"]).iter().map(|n| json!([num::fixed(*n, 0), num::fixed(*n, 1), num::fixed(*n, 2), num::text(*n)])).collect()),
        "vmStat" => wire(parse_vm_stat(word(&q["out"]))),
        "probe" => probe(q),
        "verdict" => wire(dispatch_resource_block(&Round(q), &Rules, &hold(&q["hold"]))),
        "slots" => wire(fleet_slot_budget(need(&q["cores"]), need(&q["ours"]), need(&q["running"]), number(&q["other"]))),
        "smooth" => smooth(q),
        "structural" => {
            let machine = Machine { cores: need(&q["cores"]), total_mem_bytes: need(&q["totalMem"]), ..Machine::default() };
            Ok(json!([structural_dispatch_capacity(&machine, true), structural_dispatch_capacity(&machine, false)]))
        }
        "capacity" => capacity(q),
        "settings" => settings(q),
        "weights" => weights(q),
        "reservations" => reservations(q),
        "exemption" => Ok(json!(can_start_no_check_exemption(yes(&q["clear"]), number(&q["held"]), need(&q["gb"])))),
        "noLocalChecks" => {
            let commands: Vec<String> = list(&q["commands"]).iter().filter_map(text).collect();
            Ok(json!(board_has_no_local_checks(&commands, word(&q["template"]), &Rules)))
        }
        "signal" => signal(q),
        "defaults" => defaults(q),
        "plan" => plan(q),
        "hold" => dispatch_hold(q),
        "checkQueue" => check_queue(q),
        "pressure" => Ok(json!([wire(live_pressure_band(need(&q["value"]), need(&q["threshold"])))?, wire(cap_mode(q["mode"].as_str()))?])),
        other => Err(format!("unknown question {other}")),
    }
}

fn main() {
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        let reply = match serde_json::from_str::<Value>(&line).map_err(|e| e.to_string()).and_then(|q| answer(&q)) {
            Ok(value) => json!({ "value": value }),
            Err(error) => json!({ "error": error }),
        };
        if writeln!(out, "{}", stringify(&reply)).and_then(|()| out.flush()).is_err() {
            return;
        }
    }
}
