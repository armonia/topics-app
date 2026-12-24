//! The operations of the parity driver: fake ports built from the JSON arguments.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;

use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use crate::ports::*;

use super::*;

fn s(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().map(|v| s(v).to_string()).collect()
}

fn from<T: DeserializeOwned>(value: &Value) -> Result<T, String> {
    serde_json::from_value(value.clone()).map_err(|e| e.to_string())
}

fn items(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

struct Machine<'a>(&'a Value);

impl AvailableMemoryDeps for Machine<'_> {
    fn platform(&self) -> &str {
        s(&self.0["platform"])
    }
    fn read(&self, path: &str) -> Option<String> {
        self.0["files"][path].as_str().map(str::to_string)
    }
    fn read_vm_stat(&self) -> Option<String> {
        self.0["vmStat"].as_str().map(str::to_string)
    }
    fn free_bytes(&self) -> Option<f64> {
        self.0["free"].as_f64()
    }
}

impl MemoryReadPorts for Machine<'_> {
    fn platform(&self) -> &str {
        s(&self.0["platform"])
    }
    fn run(&self, argv: &[&str]) -> Option<RunResult> {
        let out = &self.0["runs"][argv.join(" ")];
        if out.is_null() {
            return None;
        }
        Some(RunResult {
            missing: out["missing"].as_bool().unwrap_or(false),
            timed_out: out["timedOut"].as_bool().unwrap_or(false),
            code: out["code"].as_i64(),
            stdout: s(&out["stdout"]).to_string(),
        })
    }
    fn read_file(&self, path: &str) -> Option<String> {
        self.0["files"][path].as_str().map(str::to_string)
    }
    fn loadavg(&self) -> Vec<f64> {
        items(&self.0["load"]).filter_map(Value::as_f64).collect()
    }
    fn total_mem_bytes(&self) -> f64 {
        self.0["totalmem"].as_f64().unwrap_or(0.0)
    }
    fn vm_stat_bin(&self) -> String {
        s(&self.0["vmStatBin"]).into()
    }
    fn sysctl_bin(&self) -> String {
        s(&self.0["sysctlBin"]).into()
    }
    fn parse_vm_stat(&self, _text: &str) -> DarwinVmStat {
        let p = &self.0["parsedVm"];
        DarwinVmStat {
            avail_gb: p["availGB"].as_f64(),
            page_size: p["pageSize"].as_f64(),
            compressor_pages: p["compressorPages"].as_f64(),
            swapins: p["swapins"].as_f64(),
        }
    }
    fn parse_swap_used_mb(&self, _text: &str) -> Option<f64> {
        self.0["parsedSwap"].as_f64()
    }
}

struct Ledger {
    total: f64,
}

impl CardPeakPorts for Ledger {
    fn total_mem_bytes(&self) -> f64 {
        self.total
    }
    fn note_check_tree(&self, _task_id: &str, _mb: Option<f64>) {}
    fn check_peak_mb(&self, _task_id: &str) -> Option<f64> {
        None
    }
    fn check_tree_mb(&self, _task_id: &str) -> Option<f64> {
        None
    }
    fn descendant_pids(&self, pid: i64) -> Vec<i64> {
        vec![pid]
    }
    fn proc_footprint_kb(&self, _pid: i64) -> Option<f64> {
        None
    }
}

struct Queue<'a>(&'a Value);

impl Queue<'_> {
    fn list(&self, key: &str) -> Result<Vec<String>, String> {
        if self.0[key].is_null() {
            return Err(key.into());
        }
        Ok(strings(&self.0[key]))
    }
}

impl MemoryQueuePorts for Queue<'_> {
    fn queue_cards(&self, ids: &[String]) -> Result<Vec<QueueCard>, String> {
        if self.0["cardsThrow"] == true {
            return Err("cards".into());
        }
        ids.iter().filter(|id| !self.0["cards"][id.as_str()].is_null()).map(|id| from(&self.0["cards"][id.as_str()])).collect()
    }
    fn active_task_ids(&self) -> Result<Vec<String>, String> {
        self.list("active")
    }
    fn waiter_ids(&self) -> Result<Vec<String>, String> {
        self.list("waiters")
    }
    fn can_wait(&self, task: &QueueCard) -> Result<bool, String> {
        Ok(!strings(&self.0["cannotWait"]).contains(&task.id))
    }
    fn board_order(&self, project_ids: &[String]) -> Result<Vec<String>, String> {
        if self.0["boardOrder"].is_null() {
            return Ok(project_ids.iter().rev().cloned().collect());
        }
        Ok(strings(&self.0["boardOrder"]))
    }
    fn memory_reading(&self) -> Option<(Option<f64>, Option<i64>)> {
        let m = &self.0["memory"];
        (!m.is_null()).then(|| (m["freeGB"].as_f64(), m["at"].as_i64()))
    }
    fn held_latest_gb(&self) -> Option<f64> {
        self.0["held"].as_f64()
    }
    fn memory_history(&self) -> Result<Vec<HistoryPoint>, String> {
        from(&self.0["history"])
    }
    fn memory_consumers(&self) -> Result<Vec<(String, f64)>, String> {
        Ok(items(&self.0["consumers"]).map(|c| (s(&c["label"]).to_string(), c["gb"].as_f64().unwrap_or(f64::NAN))).collect())
    }
    fn cost_gb(&self, task: Option<&QueueCard>) -> Result<f64, String> {
        match task {
            Some(task) => self.0["costs"][task.id.as_str()].as_f64().ok_or_else(|| "cost".into()),
            None => self.0["cost"].as_f64().ok_or_else(|| "cost".into()),
        }
    }
    fn start_gb(&self) -> Result<f64, String> {
        self.0["startGB"].as_f64().ok_or_else(|| "startGB".into())
    }
}

/// A dispatcher whose cards change when a round runs.
struct Board {
    scenario: Value,
    cards: RefCell<Value>,
    in_flight: RefCell<Vec<String>>,
    notified: Cell<u32>,
}

impl MemoryStartPorts for Board {
    type Task = Value;
    fn get_task(&self, _project_id: &str, task_id: &str) -> Result<Option<Value>, String> {
        let card = self.cards.borrow()[task_id].clone();
        Ok((!card.is_null()).then_some(card))
    }
    fn status<'a>(&self, task: &'a Value) -> &'a str {
        s(&task["status"])
    }
    fn is_in_flight(&self, task_id: &str) -> bool {
        self.in_flight.borrow().iter().any(|t| t == task_id)
    }
    fn is_remote_task(&self, task: &Value) -> bool {
        task["remote"] == true
    }
    fn is_memory_waiter(&self, task: &Value) -> bool {
        task["waiter"] == true
    }
    fn local_memory_seat_taken(&self) -> bool {
        self.scenario["seatTaken"] == true
    }
    fn checks_running(&self) -> i64 {
        self.scenario["checks"].as_i64().unwrap_or(0)
    }
    fn dispatch(&self, _project_id: &str) -> Result<(), String> {
        if let Some(error) = self.scenario["dispatchError"].as_str() {
            return Err(error.into());
        }
        for id in strings(&self.scenario["starts"]) {
            self.cards.borrow_mut()[id.as_str()]["status"] = "in_progress".into();
            self.in_flight.borrow_mut().push(id);
        }
        Ok(())
    }
    fn notify_queue(&self) {
        self.notified.set(self.notified.get() + 1);
    }
}

struct Install<'a> {
    scenario: &'a Value,
    calls: RefCell<Vec<Value>>,
}

impl FootprintPorts for Install<'_> {
    fn platform(&self) -> &str {
        s(&self.scenario["platform"])
    }
    fn snapshot(&self) -> Vec<PsRow> {
        from(&self.scenario["rows"]).unwrap_or_default()
    }
    fn fleet_roots(&self, _rows: &[PsRow]) -> Vec<(String, i64)> {
        items(&self.scenario["roots"]).map(|r| (s(&r["kind"]).to_string(), r["pid"].as_i64().unwrap_or(0))).collect()
    }
    fn responsible_pid(&self, pid: i64) -> Option<i64> {
        self.scenario["responsible"][pid.to_string()].as_i64()
    }
    fn proc_footprint_kb(&self, pid: i64) -> Option<f64> {
        self.scenario["footprint"][pid.to_string()].as_f64()
    }
    fn investigation_board_id(&self) -> Option<String> {
        self.scenario["boardId"].as_str().map(str::to_string)
    }
    fn find_open_twin(&self, _project_id: &str, _fingerprint: &str) -> Result<Option<String>, String> {
        Ok(self.scenario["open"].as_str().map(str::to_string))
    }
    fn add_comment(&self, input: Value) -> Result<(), String> {
        self.calls.borrow_mut().push(json!(["addComment", input]));
        Ok(())
    }
    fn create_task(&self, input: Value) -> Result<Value, String> {
        self.calls.borrow_mut().push(json!(["create", input]));
        Ok(json!({ "id": "new" }))
    }
    fn emit(&self, task: Value) {
        self.calls.borrow_mut().push(json!(["emit", task]));
    }
}

struct PsOwned {
    text: Option<String>,
    responsible: HashMap<String, i64>,
    footprint: HashMap<String, f64>,
    markers: Vec<String>,
}

impl MemoryOwnersPorts for PsOwned {
    fn read_ps(&self) -> Option<String> {
        self.text.clone()
    }
    fn responsible_pid(&self, pid: i64) -> Option<i64> {
        self.responsible.get(&pid.to_string()).copied()
    }
    fn proc_footprint_kb(&self, pid: i64) -> Option<f64> {
        self.footprint.get(&pid.to_string()).copied()
    }
    fn our_markers(&self) -> Vec<String> {
        self.markers.clone()
    }
}

pub fn drive(op: &str, args: &Value) -> Result<Value, String> {
    let text = s(&args["text"]);
    Ok(match op {
        "linuxMemory" => json!(parse_linux_memory(text)),
        "cgroupPath" => json!(parse_cgroup_v2_path(text)),
        "cgroupMount" => json!(parse_cgroup2_mount(text)),
        "vmStat" => json!(parse_vm_stat(text)),
        "available" => json!(read_available_memory_mb(&Machine(args))),
        "peaks" => {
            let path = std::path::PathBuf::from(s(&args["path"]));
            let peaks = CardPeaks::new(Ledger { total: args["totalmem"].as_f64().unwrap_or(0.0) });
            peaks.load_file(path, args["now"].as_i64().unwrap_or(0));
            for r in items(&args["records"]) {
                peaks.record(s(&r["id"]), r["gb"].as_f64().unwrap_or(f64::NAN), r["at"].as_i64().unwrap_or(0));
            }
            json!({
                "recent": peaks.recent_gb(),
                "measured": peaks.measured_gb(args["now"].as_i64().unwrap_or(0)),
                "one": peaks.peak_gb(s(&args["query"])),
                "observed": peaks.observed_peak_gb(s(&args["query"])),
            })
        }
        "pressureName" => json!(parse_pressure_name(text)),
        "wired" => json!(parse_wired_mb(text)),
        "meminfo" => parse_linux_meminfo(text),
        "swapins" => json!(parse_linux_swapins(text)),
        "topGroups" => {
            let (mem, cpu) = top_app_groups(text, 5);
            json!({ "topMem": mem, "topCpu": cpu })
        }
        "parseHistory" => Value::Array(parse_memory_history(text)),
        "buildSample" => {
            let reading = args["reading"].as_object().cloned().ok_or("reading")?;
            let previous = (!args["previous"].is_null()).then(|| &args["previous"]);
            build_sample(reading, args["t"].as_i64().unwrap_or(0), previous)
        }
        "history" => {
            let samples = parse_memory_history(text);
            let now = args["now"].as_i64().unwrap_or(0);
            json!({
                "pruned": prune_memory_history(&samples, now, args["days"].as_f64().unwrap_or(0.0)),
                "seconds": sustained_swap_seconds(&samples, now),
                "sustained": sustained_swap_pressure(&samples, now),
                "check": pressure_check(&samples, now),
            })
        }
        "readMemory" => Value::Object(read_memory(&Machine(args))),
        "sampler" => {
            let history = MemoryHistory::new(s(&args["path"]).into());
            for round in items(&args["rounds"]) {
                let reading = round["reading"].as_object().cloned().unwrap_or_default();
                history.tick(round["days"].as_f64().unwrap_or(0.0), || reading, round["now"].as_i64().unwrap_or(0));
            }
            json!(std::fs::read_to_string(s(&args["path"])).ok())
        }
        "dispatchHistory" => {
            let mut history = DispatchMemoryHistory::default();
            let recorded: Vec<bool> = items(&args["records"])
                .map(|r| history.record(r["at"].as_f64().unwrap_or(f64::NAN), r["freeGB"].as_f64().unwrap_or(f64::NAN), r["running"].as_f64()))
                .collect();
            json!({ "recorded": recorded, "points": history.read(args["now"].as_f64().unwrap_or(0.0)) })
        }
        "consumerLabel" => json!(memory_consumer_label(text)),
        "encodeRef" => json!(encode_memory_queue_ref(text)),
        "decodeRef" => json!(decode_memory_queue_ref(text)),
        "title" => json!(memory_queue_title(text)),
        "consumerName" => json!(memory_queue_consumer_label(text)),
        "snapshot" => memory_queue_snapshot(&Queue(args))?,
        "publisher" => {
            let mut publisher = MemoryQueuePublisher::default();
            let mut out = Vec::new();
            for queue in items(&args["snapshots"]) {
                let changed = publisher.notify(&json!({ "queue": queue }));
                let frames: Vec<Value> = changed.iter().map(|id| publisher.frame(json!({ "id": id }))).collect();
                out.push(json!(frames));
            }
            Value::Array(out)
        }
        "start" => {
            let board = Board {
                scenario: args.clone(),
                cards: RefCell::new(args["cards"].clone()),
                in_flight: RefCell::new(strings(&args["inFlight"])),
                notified: Cell::new(0),
            };
            let controller = MemoryStartController::new(board);
            let results: Vec<Value> = strings(&args["calls"])
                .iter()
                .map(|id| match controller.start_anyway("p", id) {
                    Ok(result) => json!(result),
                    Err(error) => json!({ "error": error }),
                })
                .collect();
            json!({
                "results": results,
                "notified": controller.ports.notified.get(),
                "selected": controller.selected_task("p"),
                "pending": controller.has_pending("a"),
            })
        }
        "pressureSignal" => {
            let mut signal = MemoryPressureSignal::new(args["initial"] == true);
            let frames: Vec<Value> = items(&args["updates"]).filter_map(|u| signal.update(u == &Value::Bool(true))).collect();
            json!({ "frames": frames, "frame": signal.frame() })
        }
        "floor" => {
            let gb = checks_mem_floor_gb(args["value"].as_f64());
            json!({ "gb": gb, "off": checks_mem_floor_is_off(gb) })
        }
        "verdict" => {
            let thresholds = if args["thresholds"].is_null() { PressureThresholds::default() } else { from(&args["thresholds"])? };
            json!(pressure_verdict(&from(&args["reading"])?, &thresholds))
        }
        "pressureLevel" => json!(parse_pressure_level(text)),
        "fromSamples" => {
            let mut history = SwapHistory::default();
            let thresholds = PressureThresholds::default();
            let out: Vec<Value> = items(&args["rounds"])
                .map(|round| {
                    let samples: Vec<MemSample> = from(&round["samples"]).unwrap_or_default();
                    let with = (args["history"] == true).then_some(&mut history);
                    json!(pressure_from_samples(
                        &samples,
                        round["now"].as_f64().unwrap_or(0.0),
                        s(&args["platform"]),
                        args["ram"].as_f64(),
                        &thresholds,
                        with,
                        args["gap"].as_f64().unwrap_or(0.0),
                    ))
                })
                .collect();
            json!(out)
        }
        "familyName" => json!(app_family_name(text)),
        "psRows" => json!(parse_ps_mem_rows(text)),
        "owners" => {
            let rows = parse_ps_mem_rows(text);
            let owners = memory_owners(&OwnersInput {
                rows: &rows,
                self_pid: args["self"].as_i64().unwrap_or(0),
                our_markers: &strings(&args["markers"]),
                owner_of: &|pid| args["responsible"][pid.to_string()].as_i64(),
                top: args["top"].as_u64().map_or(OWNER_TOP_N, |n| n as usize),
                floor_gb: args["floor"].as_f64().unwrap_or(OWNER_FLOOR_GB),
            });
            json!({ "owners": owners, "sentence": format_memory_owners(&owners), "field": memory_owners_log_field(&owners) })
        }
        "reader" => {
            let owned = PsOwned {
                text: args["text"].as_str().map(str::to_string),
                responsible: from(&args["responsible"]).unwrap_or_default(),
                footprint: from(&args["footprint"]).unwrap_or_default(),
                markers: strings(&args["markers"]),
            };
            let reader = MemoryOwnersReader::new(owned, args["self"].as_i64().unwrap_or(0), true);
            reader.sample();
            json!(reader.latest())
        }
        "watch" => {
            let install = Install { scenario: args, calls: RefCell::default() };
            let now = args["now"].as_i64().unwrap_or(0);
            let threshold = memory_watch_threshold_mb(args["env"].as_str());
            let mut lines = String::new();
            let mut streak = 0;
            let mut outcomes = Vec::new();
            let mut sample = None;
            for _ in 0..args["rounds"].as_u64().unwrap_or(1) {
                sample = measure_topics_footprint(&install, now);
                let mut append = |line: &str| {
                    lines.push_str(line);
                    Ok(())
                };
                outcomes.push(run_memory_watch(&install, sample.clone(), threshold, &mut append, &mut streak)?);
            }
            json!({ "outcomes": outcomes, "sample": sample, "lines": lines, "calls": *install.calls.borrow() })
        }
        _ => return Err(format!("unknown op {op}")),
    })
}
