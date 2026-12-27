//! Answers `parity-queues.test.ts`: one JSON question per line, one answer.
//! Not a server.

use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::sync::{watch, Notify};
use topics_server_capacity::api::*;
use topics_server_capacity::capacity::testing::Machine;
use topics_server_capacity::queues::testing::{lock, Events, HandMachine, MemoryTurn, ScriptedBoard, ScriptedClient, WrittenRules};
use topics_server_core::js::stringify;

type Answer = Result<Value, String>;
type Log = Arc<Mutex<Vec<Value>>>;

fn wire(v: impl serde::Serialize) -> Answer {
    serde_json::to_value(v).map_err(|e| e.to_string())
}

fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

fn word(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}

fn run<T>(work: impl std::future::Future<Output = T>) -> Result<T, String> {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_time().build().map_err(|e| e.to_string())?;
    Ok(runtime.block_on(work))
}

/// Lets every task that can go on do so.
async fn settle() {
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
}

fn slot_lines(q: &Value) -> Answer {
    let (label, text, run) = (word(&q["label"]), word(&q["text"]), word(&q["run"]));
    let ms = q["queuedMs"].as_f64().unwrap_or(0.0);
    Ok(json!({
        "waiting": slot_waiting_line(label),
        "acquired": slot_acquired_line(label, ms, q["run"].as_str()),
        "again": slot_queued_again_line(label, run, word(&q["pid"]), word(&q["group"])),
        "hasWaiting": has_slot_waiting(text),
        "queued": parse_slot_acquired(text),
        "run": parse_slot_run(text).map(|r| json!({ "run": r.run, "end": r.end })),
        "queuedAgain": find_slot_queued_again(text, run).map(|a| json!({ "end": a.end, "pid": a.pid, "group": a.group })),
        "reacquired": find_slot_reacquired(text, run).map_or(-1, |end| end as i64),
    }))
}

fn config(over: &Value) -> HeavySlotConfig {
    let d = HEAVY_SLOT_DEFAULTS;
    let n = |key: &str, default: f64| over[key].as_f64().unwrap_or(default);
    HeavySlotConfig {
        max_slots: n("maxSlots", d.max_slots),
        mem_floor_gb: n("memFloorGB", d.mem_floor_gb),
        check_cost_gb: n("checkCostGB", d.check_cost_gb),
        warmup_ms: n("warmupMs", d.warmup_ms),
        critical_mem_gb: n("criticalMemGB", d.critical_mem_gb),
        cpu_ceiling_pct: n("cpuCeilingPct", d.cpu_ceiling_pct),
        load_ceiling_per_core: n("loadCeilingPerCore", d.load_ceiling_per_core),
        lease_ttl_ms: n("leaseTtlMs", d.lease_ttl_ms),
        max_run_ms: n("maxRunMs", d.max_run_ms),
        waiter_ttl_ms: n("waiterTtlMs", d.waiter_ttl_ms),
    }
}

/// `of` in a step is the id of the n-th answer, as a caller would send it back.
fn broker(q: &Value) -> Answer {
    let machine = HandMachine::new(q["now"].as_i64().unwrap_or(0), None, None);
    let mut broker = HeavySlotBroker::new(machine, config(&q["config"]));
    let mut ids: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for step in list(&q["steps"]) {
        let id = step["of"].as_u64().and_then(|n| ids.get(n as usize)).cloned().or_else(|| step["id"].as_str().map(str::to_string));
        out.push(match word(&step["do"]) {
            "machine" => {
                *lock(&broker.machine.now) += step["ms"].as_i64().unwrap_or(0);
                *lock(&broker.machine.pressure) = HeavyPressure { available_mem_gb: step["mem"].as_f64(), cpu_pct: step["cpu"].as_f64(), load_per_core: step["load"].as_f64() };
                *lock(&broker.machine.dead) = list(&step["dead"]).iter().filter_map(Value::as_i64).collect();
                Value::Null
            }
            "request" => {
                let answer = wire(broker.request(word(&step["label"]), step["pid"].as_i64(), id.as_deref()))?;
                ids.push(word(&answer["id"]).to_string());
                answer
            }
            "renew" => json!(broker.renew(id.as_deref().unwrap_or("none"))),
            "release" => json!(broker.release(id.as_deref().unwrap_or("none"))),
            _ => wire(broker.status())?,
        });
    }
    Ok(Value::Array(out))
}

fn admit(q: &Value) -> Answer {
    let pressure = HeavyPressure { available_mem_gb: q["mem"].as_f64(), cpu_pct: q["cpu"].as_f64(), load_per_core: q["load"].as_f64() };
    let n = |key: &str| q[key].as_u64().unwrap_or(0) as usize;
    wire(admits(n("held"), pressure, &config(&q["config"]), n("warming")))
}

/// Which of these processes the broker of the real machine believes alive.
fn alive(q: &Value) -> Answer {
    let mut broker = default_heavy_slot_broker(Machine { platform: "win32", total_mem_bytes: 64e9, ..Machine::default() });
    for pid in list(&q["pids"]) {
        broker.request("x", pid.as_i64(), None);
    }
    let status = broker.status();
    let mut pids: Vec<i64> = status.held.iter().filter_map(|l| l.pid).chain(status.waiting.iter().filter_map(|w| w.pid)).collect();
    pids.sort_unstable();
    Ok(json!(pids))
}

/// Every job writes its start and its end; the `nested` ones are asked from inside.
async fn serial_job(queue: SerialQueue, log: Log, spec: Value) -> Result<String, String> {
    let name = word(&spec["name"]);
    lock(&log).push(json!(["start", spec["key"], name]));
    for _ in 0..spec["turns"].as_u64().unwrap_or(0) {
        tokio::task::yield_now().await;
    }
    for child in list(&spec["nested"]) {
        let (log, child) = (log.clone(), child.clone());
        let key = word(&child["key"]).to_string();
        // Nobody awaits it: it runs all the same.
        drop(queue.enqueue(&key, async move { lock(&log).push(json!(["start", child["key"], child["name"]])) }));
    }
    lock(&log).push(json!(["end", spec["key"], name]));
    if spec["fails"] == true { Err(format!("fail-{name}")) } else { Ok(format!("ok-{name}")) }
}

fn serial(q: &Value) -> Answer {
    run(async {
        let (queue, log) = (SerialQueue::default(), Log::default());
        let mut out = Vec::new();
        for round in list(&q["rounds"]) {
            let ask = |spec: &Value| queue.enqueue(word(&spec["key"]), serial_job(queue.clone(), log.clone(), spec.clone()));
            let jobs: Vec<_> = list(round).iter().map(ask).collect();
            let asked = queue.size();
            let mut results = Vec::new();
            for job in jobs {
                results.push(match job.await {
                    Ok(Ok(value)) => json!(value),
                    Ok(Err(error)) => json!({ "error": error }),
                    Err(error) => json!({ "error": error.to_string() }),
                });
            }
            settle().await;
            out.push(json!({ "asked": asked, "results": results, "left": queue.size() }));
        }
        let log = lock(&log).clone();
        json!({ "rounds": out, "log": log })
    })
}

fn integration(q: &Value) -> Answer {
    let events = Events::default();
    let queue = ScriptedBoard::queue(q["world"].clone(), events.clone());
    run(async {
        for ids in list(&q["rounds"]) {
            for id in list(ids) {
                queue.request("p", word(id));
            }
            queue.idle("p").await;
            events.push(json!(["idle", queue.pending("p")]));
        }
    })?;
    Ok(Value::Array(events.all()))
}

fn late(q: &Value) -> Answer {
    let events = Events::default();
    let rules = WrittenRules { notices: q["notices"].clone(), classified: q["classified"].clone() };
    let mut lane = LateAnswerLane::new(MemoryTurn::new(q.clone(), events.clone()), rules);
    for step in list(&q["steps"]) {
        let (text, message) = (word(&step["text"]), step.get("message"));
        match word(&step["on"]) {
            "text" => {
                if let Err(error) = lane.on_text_delta(text) {
                    events.push(json!(["threw", error]));
                }
            }
            "thinking" => lane.on_thinking_delta(text),
            "done" => lane.on_done(message),
            "aborted" => lane.on_aborted(message),
            "error" => lane.on_error(text),
            "heard" => lane.on_heard(text),
            _ => lane.on_dropped(text),
        }
        events.push(json!(["then", lane.is_open()]));
    }
    Ok(json!({ "content": lane.turn.content, "thinking": lane.turn.thinking, "blocks": lane.turn.blocks, "events": events.all() }))
}

fn command_place(q: &Value) -> Answer {
    let events = Events::default();
    let stop = Arc::new(watch::channel(q["stop"] == "before").0);
    let gate = Arc::new(Notify::new());
    let client = ScriptedClient { question: q.clone(), events: events.clone(), stop: stop.clone(), gate: gate.clone() };
    let line = Arc::new(HeavyCommandLine::new(client, heavy_max_wait_ms(q["raw"].as_str()), heavy_port(None, None)));
    run(async {
        let asking = tokio::spawn({
            let (line, label, heard) = (line.clone(), word(&q["label"]).to_string(), stop.subscribe());
            async move { line.acquire(&label, Some(heard)).await }
        });
        settle().await;
        if q["stop"] == "wait" {
            stop.send_replace(true);
            settle().await;
            events.push(json!(["returned", asking.is_finished()]));
            gate.notify_one();
        }
        let lease = asking.await.ok().flatten();
        events.push(json!(["lease", lease.is_some()]));
        if let Some(lease) = lease {
            lease.release();
        }
        settle().await;
    })?;
    Ok(Value::Array(events.all()))
}

/// How many times the server is looked for by commands asked one after the other.
fn base_kept(q: &Value) -> Answer {
    let events = Events::default();
    let client = ScriptedClient {
        question: json!({ "base": q["base"], "grants": false }),
        events: events.clone(),
        stop: Arc::new(watch::channel(false).0),
        gate: Arc::default(),
    };
    let port = heavy_port(q["bunPort"].as_str(), q["port"].as_str());
    let line = HeavyCommandLine::new(client, 1000.0, port.clone());
    run(async {
        for _ in 0..q["times"].as_u64().unwrap_or(0) {
            line.acquire("tsc", None).await;
        }
    })?;
    Ok(json!([events.of("base").len(), port]))
}

fn answer(q: &Value) -> Answer {
    match word(&q["ask"]) {
        "constants" => Ok(json!({ "HEAVY_SLOT_DEFAULTS": HEAVY_SLOT_DEFAULTS, "DEFAULT_MAX_BATCH": DEFAULT_MAX_BATCH, "DEFAULT_COLLECT_MS": DEFAULT_COLLECT_MS })),
        "commands" => Ok(list(&q["commands"]).iter().map(|c| json!([is_heavy_command(word(c)), heavy_label(word(c))])).collect()),
        "slotLines" => slot_lines(q),
        "admits" => admit(q),
        "broker" => broker(q),
        "alive" => alive(q),
        "serial" => serial(q),
        "integration" => integration(q),
        "late" => late(q),
        "maxWait" => Ok(json!(heavy_max_wait_ms(q["raw"].as_str()))),
        "commandPlace" => command_place(q),
        "baseKept" => base_kept(q),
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
