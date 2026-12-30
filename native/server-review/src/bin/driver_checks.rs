//! Runs the `checks` group for `parity/checks.test.ts`: a list of questions per
//! line, the list of the answers. The host is a fake with what the ports ask for.
//! Not a server.

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use regex::Regex;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};
use topics_server_core::rusqlite::Connection;
use topics_server_review::api::checks::*;
use topics_server_review::ports::checks::*;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn text(v: &Value) -> Option<String> {
    v.as_str().map(str::to_string)
}

fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn typed<T: serde::de::DeserializeOwned>(v: &Value) -> T {
    serde_json::from_value(v.clone()).unwrap_or_else(|e| panic!("bad question {v}: {e}"))
}

/// What happened, in order.
type Events = Arc<Mutex<Vec<Value>>>;

#[derive(Default)]
struct Host {
    events: Events,
    runs: Mutex<Vec<Arc<FreezableRun>>>,
    tree_kb: Option<f64>,
    peak: Mutex<Option<f64>>,
}

impl CheckWords for Host {
    fn max_checks(&self) -> usize {
        6
    }
    fn not_measured_exit(&self) -> i64 {
        97
    }
    fn is_ci_evidence(&self, cmd: &str) -> bool {
        cmd.trim().starts_with("github-ci:")
    }
    fn gates_ci_cmd(&self) -> String {
        "github-ci:gates".into()
    }
    fn unit_ci_cmd(&self) -> String {
        "github-ci:unit".into()
    }
    fn gates_steps(&self) -> Vec<String> {
        [
            "Typecheck (client + server ratchet + e2e)",
            "Lint client + relay worker + server (eslint)",
            "Static guard rails (any in 6 ratcheted files / NUL / unreferenced code (an import from a test counts as a use) / eslint-disable / test skip / long dash / bloat / UI language / E2E sleeps)",
        ]
        .map(str::to_string)
        .to_vec()
    }
    fn delivery_stopped_note(&self) -> String {
        "Consegna fermata dai controlli automatici".into()
    }
    fn checks_summary_green(&self, skipped: &[(String, String)]) -> String {
        if skipped.is_empty() {
            return "Checks pre-review verdi.".into();
        }
        format!("Checks pre-review verdi (saltati: {}).", skipped.iter().map(|(n, w)| format!("{n}, {w}")).collect::<Vec<_>>().join("; "))
    }
    fn stale_checks_note(&self, measured: bool) -> String {
        format!("stale {measured}")
    }
}

impl RunRegistry for Host {
    fn register_run(&self, run: Arc<FreezableRun>) {
        lock(&self.runs).push(run);
    }
    fn unregister_run(&self, id: &str) {
        lock(&self.runs).retain(|r| r.id != id);
    }
    fn freezable_runs(&self) -> Vec<Arc<FreezableRun>> {
        lock(&self.runs).clone()
    }
}

#[cfg(unix)]
fn signal(pid: i32, sig: i32) {
    // SAFETY: the driver only signals the groups of its own checks.
    unsafe { libc::kill(pid, sig) };
}
#[cfg(not(unix))]
fn signal(_: i32, _: i32) {}

impl Processes for Host {
    fn kill_tree_and_group(&self, pid: u32) -> BoxFuture<()> {
        Box::pin(async move {
            let pid = pid as i32;
            signal(-pid, 15);
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(500)).await;
                signal(-pid, 9);
            });
        })
    }
    fn low_priority_argv(&self, argv: Vec<String>) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        if cfg!(target_os = "macos") {
            out.extend(["/usr/sbin/taskpolicy", "-c", "utility"].map(str::to_string));
        }
        if Path::new("/usr/bin/nice").exists() {
            out.extend(["/usr/bin/nice", "-n", "15"].map(str::to_string));
        }
        out.extend(argv);
        out
    }
    fn pinned_bun_path(&self, _: &Path, _: Option<&str>) -> (Option<String>, Option<String>) {
        (None, None)
    }
    fn gate_slots(&self) -> i64 {
        std::thread::available_parallelism().map_or(4, |n| n.get() as i64 / 4).max(2)
    }
    fn process_state(&self, pid: i64) -> Option<String> {
        let out = std::process::Command::new("ps").args(["-o", "stat=", "-p", &pid.to_string()]).output().ok()?;
        Some(String::from_utf8_lossy(&out.stdout).trim().to_string()).filter(|s| !s.is_empty())
    }
    fn tree_footprint_kb(&self, _: u32) -> BoxFuture<Option<f64>> {
        let kb = self.tree_kb;
        Box::pin(async move { kb })
    }
    fn record_card_live_tree(&self, _: &str, _: Option<f64>) {}
    fn record_card_mem_peak(&self, _: &str, gb: f64) {
        *lock(&self.peak) = Some(gb);
    }
}

fn capture(re: &str, text: &str) -> Option<(Vec<String>, usize)> {
    let found = Regex::new(re).ok()?.captures(text)?;
    Some((found.iter().skip(1).map(|g| g.map(|m| m.as_str().to_string()).unwrap_or_default()).collect(), found.get(0)?.end()))
}

impl SlotLines for Host {
    fn parse_slot_acquired(&self, text: &str) -> Option<i64> {
        Some(capture(r"\[slot\] acquired [^\n]*?: ([0-9]+) s in the queue", text)?.0[0].parse::<i64>().ok()? * 1000)
    }
    fn parse_slot_run(&self, text: &str) -> Option<(String, usize)> {
        capture(r"\[slot\] acquired [^\n]*?: [0-9]+ s in the queue[^\n]*? \(run ([0-9a-f]+)\)", text).map(|(g, end)| (g[0].clone(), end))
    }
    fn has_slot_waiting(&self, text: &str) -> bool {
        text.starts_with("[slot] waiting ") || text.contains("\n[slot] waiting ")
    }
    fn find_slot_queued_again(&self, text: &str, run: &str) -> Option<(usize, i64, i64)> {
        let (g, end) = capture(&format!(r"\[slot\] waiting [^\n]*\(run {run}, pid ([0-9]+), group ([0-9]+)\)"), text)?;
        Some((end, g[0].parse().ok()?, g[1].parse().ok()?))
    }
    fn find_slot_reacquired(&self, text: &str, run: &str) -> Option<usize> {
        capture(&format!(r"\[slot\] acquired [^\n]*\(run {run}\)"), text).map(|(_, end)| end)
    }
    fn parse_gate_slowdown(&self, text: &str) -> Option<f64> {
        let factor: f64 = capture(r"\[slot\] slower x([0-9]+(?:\.[0-9]+)?)", text)?.0[0].parse().ok()?;
        Some((factor.clamp(1.0, 3.0) * 10.0).round() / 10.0)
    }
    fn time_slack(&self, _: f64, _: usize, forced: Option<&str>) -> f64 {
        forced.and_then(|f| f.parse().ok()).unwrap_or(1.0)
    }
    fn time_slack_note(&self, slack: f64, _: f64, _: usize) -> String {
        format!("time slack x{slack:.1}")
    }
}

impl RemoteChecks for Host {
    fn runs_remotely(&self, _: &str) -> bool {
        false
    }
    fn with_remote_fallback(&self, inner: Exec) -> Exec {
        inner
    }
}

fn js_fixed(n: Option<f64>) -> String {
    n.map_or("?".into(), |n| format!("{n:.1}"))
}

impl SwapWords for Host {
    fn swap_signs(&self, v: &SwapVerdict) -> String {
        let debt = v.debt_gb_per_min.map_or("?".into(), |d| format!("{}{d:.1}", if d >= 0.0 { "+" } else { "" }));
        let share = v.swap_pct.map_or("?".into(), |p| format!("{:.1}%", p * 100.0));
        format!("swapins {}/s, memory debt {debt} GB/min, swap file {share} full", js_fixed(v.pages_read_back_per_s))
    }
    fn swap_reason(&self, v: &SwapVerdict) -> String {
        let debt = v.debt_gb_per_min.unwrap_or(0.0);
        format!(
            "il Mac è in swap da un minuto ({} pagine/s rilette dal disco, debito di memoria {}{debt:.1} GB/min)",
            js_fixed(v.pages_read_back_per_s),
            if debt >= 0.0 { "+" } else { "" }
        )
    }
}

impl ServerLog for Host {
    fn log(&self, _: LogLevel, line: &str) {
        lock(&self.events).push(json!({ "log": line }));
    }
}

// ---- the rules that only take values ----

fn queue_of(q: &Value) -> MergeQueue {
    match q["queue"].as_str() {
        Some("on") => MergeQueue::On,
        Some("off") => MergeQueue::Off,
        _ => MergeQueue::Unknown,
    }
}

fn checks_of(q: &Value) -> Vec<ReviewCheck> {
    list(&q["checks"]).iter().map(typed).collect()
}

fn decision(q: &Value) -> Value {
    let int = |v: &Value| v.as_i64().unwrap_or(0);
    let (spent, other) = (&q["spent"], &q["otherRoundRelease"]);
    let d = release_decision(&DecisionInput {
        held: typed(&q["held"]),
        swap: typed(&q["swap"]),
        floor_gb: q["floorGB"].as_f64().unwrap_or(0.0),
        load_per_core: q["loadPerCore"].as_f64(),
        other_release: other["at"].as_i64().map(|at| (at, other["running"] == true)),
        older_waiter: q["olderWaiter"] == true,
        now: int(&q["now"]),
        spent: Spent { calm_floor: int(&spent["calmFloor"]), load: int(&spent["load"]), other: int(&spent["other"]) },
        max_wait_ms: int(&q["maxWaitMs"]),
        since_boot_ms: q["sinceBootMs"].as_i64(),
    });
    json!({ "release": d.release, "wait": d.wait.map(WaitReason::as_str), "anyway": d.anyway, "heldBy": d.held_by.map(WaitReason::as_str), "budgetMs": d.budget_ms, "spentMs": d.spent_ms })
}

fn stale_stream(q: &Value) -> Value {
    json!(stale_stream_verdict(&StaleStream {
        silent_ms: q["silentMs"].as_i64().unwrap_or(0),
        timeout_ms: q["timeoutMs"].as_i64().unwrap_or(0),
        child_alive: q["childAlive"].as_bool(),
        already_resynced: q["alreadyResynced"] == true,
        tool_running: q["toolRunning"] == true,
        true_silence_ms: q["trueSilenceMs"].as_i64(),
        frozen_ms: q["frozenMs"].as_i64(),
        tool_running_ms: q["toolRunningMs"].as_i64(),
        tool_stuck_ms: q["toolStuckMs"].as_i64(),
        waiting_on_our_checks: q["waitingOnOurChecks"] == true,
    })
    .as_str())
}

fn result_text(call: &Value) -> Option<String> {
    let filled = |v: &Value| text(v).filter(|t| !t.is_empty());
    filled(&call["result"]).or_else(|| filled(&call["detail"]["output"]))
}

// ---- the bounce cap, the hold and the lights ----

struct Desk {
    events: Events,
    covers: Value,
    broken: bool,
}

impl BounceDesk for Desk {
    fn recorded_actor(&self, actor: &str, by: Option<&str>) -> String {
        let signer = by.unwrap_or("").trim();
        if signer == "agent" || signer.starts_with("agent:") { "agent".into() } else { actor.into() }
    }
    fn reviewer_covers(&self, _: &str) -> Result<Vec<String>, String> {
        Ok(list(&self.covers).iter().filter_map(text).collect())
    }
    fn owner_name(&self) -> String {
        "owner".into()
    }
    fn add_service_comment(&self, id: &str, content: &str) -> Result<(), String> {
        lock(&self.events).push(json!({ "comment": [id, content] }));
        if self.broken { Err("no".into()) } else { Ok(()) }
    }
    fn clear_land_intent(&self, id: &str) -> Result<(), String> {
        lock(&self.events).push(json!({ "land": id }));
        Ok(())
    }
}

fn bounce(q: &Value) -> Result<Value, Box<dyn std::error::Error>> {
    let db = Connection::open_in_memory()?;
    db.execute_batch("CREATE TABLE task_comments (task_id TEXT, author TEXT, kind TEXT, content TEXT)")?;
    for c in list(&q["comments"]) {
        db.execute("INSERT INTO task_comments VALUES (?, ?, ?, ?)", [c[0].as_str(), c[1].as_str(), c[2].as_str(), c[3].as_str()])?;
    }
    let desk = Desk { events: Events::default(), covers: q["covers"].clone(), broken: q["broken"] == true };
    let outcome = cap_review_bounce(
        &desk,
        &db,
        &BounceMove {
            task_id: "t1",
            project_id: Some("p1"),
            is_subtask: q["parent"].is_string(),
            current: q["current"].as_str().unwrap_or("review"),
            status: q["status"].as_str(),
            description: q["patchDescription"].as_str().or(q["description"].as_str()),
            actor: q["actor"].as_str().unwrap_or("human"),
            by: q["by"].as_str(),
            reason: q["reason"].as_str(),
        },
    )?;
    let patch = match outcome {
        CapOutcome::Unchanged => json!({ "status": q["status"], "description": q["patchDescription"] }),
        CapOutcome::Answered { description } => json!({ "status": q["status"], "description": description }),
        CapOutcome::Held { description } => json!({ "status": null, "description": description }),
    };
    let events = lock(&desk.events).clone();
    Ok(json!({ "patch": patch, "events": events, "held": is_held_by_bounce_cap(q["description"].as_str()) }))
}

fn running(q: &Value) -> Option<impl Fn(&str) -> bool + '_> {
    q["running"].is_array().then_some(|id: &str| list(&q["running"]).iter().any(|r| r == id))
}

fn hold(q: &Value) -> Result<Value, Box<dyn std::error::Error>> {
    let db = Connection::open_in_memory()?;
    if q["noTable"] != true {
        db.execute_batch("CREATE TABLE tasks (id TEXT, status TEXT, assigned_topic_id TEXT)")?;
    }
    for t in list(&q["tasks"]) {
        db.execute("INSERT INTO tasks VALUES (?, ?, ?)", [t[0].as_str(), t[1].as_str(), t[2].as_str()])?;
    }
    let live = running(q);
    Ok(json!(is_checks_hold(&db, live.as_ref().map(|f| f as &dyn Fn(&str) -> bool), q["key"].as_str().unwrap_or(""))))
}

struct Lights {
    events: Events,
    lit: Value,
}

impl ChecksLights for Lights {
    fn clear_stale(&self, is_live: &dyn Fn(&str) -> bool) -> Result<Vec<String>, String> {
        match &self.lit {
            Value::String(error) => Err(error.clone()),
            lit => Ok(list(lit).iter().filter_map(text).filter(|id| !is_live(id)).collect()),
        }
    }
    fn announce(&self, id: &str) {
        lock(&self.events).push(json!({ "announce": id }));
    }
    fn resume(&self, id: &str) {
        lock(&self.events).push(json!({ "resume": id }));
    }
    fn warn(&self, line: &str) {
        lock(&self.events).push(json!({ "log": line }));
    }
}

fn lights(q: &Value) -> Value {
    let desk = Lights { events: Events::default(), lit: q["lit"].clone() };
    let live = running(q);
    let orphaned = sweep_stale_checks_lights(&desk, live.as_ref().map(|f| f as &dyn Fn(&str) -> bool));
    let events = lock(&desk.events).clone();
    json!({ "orphaned": orphaned, "events": events })
}

fn stale_notes(q: &Value) -> Value {
    let noter = StaleChecksNoter::default();
    let mut said = Vec::new();
    for c in list(&q["calls"]) {
        noter.note(&Host::default(), c[0].as_str().unwrap_or(""), c[1].as_str(), c[2].as_str().unwrap_or(""), |note| {
            said.push(json!([c[0], note]));
            Err("not written".into())
        });
    }
    json!(said)
}

// ---- the brakes on a stepped clock ----

type Sleepers = Mutex<Vec<oneshot::Sender<()>>>;

/// Sleepers wake only when the clock is stepped: first the running commands, then
/// the waits, so that a command ends before anybody polls.
#[derive(Default)]
struct Stepped {
    now: AtomicI64,
    working: Sleepers,
    waiting: Sleepers,
}

impl Stepped {
    fn now(&self) -> i64 {
        self.now.load(Ordering::SeqCst)
    }
    async fn asleep(sleepers: &Sleepers) {
        let (wake, woken) = oneshot::channel();
        lock(sleepers).push(wake);
        let _ = woken.await;
    }
    async fn sleep(self: Arc<Self>) {
        Self::asleep(&self.waiting).await;
    }
    async fn settle() {
        for _ in 0..40 {
            tokio::task::yield_now().await;
        }
    }
    async fn step(&self, ms: i64) {
        self.now.fetch_add(ms, Ordering::SeqCst);
        for sleepers in [&self.working, &self.waiting] {
            let due = std::mem::take(&mut *lock(sleepers));
            for wake in due {
                let _ = wake.send(());
            }
            Self::settle().await;
        }
    }
}

/// The value in force at the time of the clock, of a list of `[from, value]`. The
/// word `throw` is a reading that could not be taken.
fn reading<T: Send + 'static>(clock: &Arc<Stepped>, timeline: &Value, read: impl Fn(&Value) -> Option<T> + Send + Sync + 'static) -> Arc<dyn Fn() -> Option<T> + Send + Sync> {
    let (clock, timeline) = (clock.clone(), timeline.clone());
    Arc::new(move || {
        let now = clock.now();
        let entry = list(&timeline).iter().rev().find(|e| e[0].as_i64().unwrap_or(0) <= now)?;
        if entry[1] == "throw" { None } else { read(&entry[1]) }
    })
}

async fn waiter(q: &Value) -> Value {
    let clock = Arc::new(Stepped::default());
    let host = Arc::new(Host::default());
    let brakes = Brakes::new(host.clone());
    let mut floor = MemoryFloor::new(
        reading(&clock, &q["held"], |v| Some(typed(v))),
        reading(&clock, &q["swap"], |v| Some(typed(v))),
        reading(&clock, &q["floorGB"], Value::as_f64),
    );
    if q["load"].is_array() {
        floor.load_per_core = Some(reading(&clock, &q["load"], Value::as_f64));
    }
    if let Some(at) = q["bootedAt"].as_i64() {
        floor.booted_at = Some(Arc::new(move || Some(at)));
    }
    floor.max_wait_ms = q["maxWaitMs"].as_i64();
    let (now, sleep) = (clock.clone(), clock.clone());
    floor.now = Arc::new(move || now.now());
    floor.sleep = Arc::new(move |_| Box::pin(sleep.clone().sleep()));
    let abort = Cancel::default();
    // Apart from the log: which of the two comes first within one step is nobody's promise.
    let starts = Events::default();
    for (i, round) in list(&q["rounds"]).iter().enumerate() {
        let waiter = brakes.memory_waiter(Some(floor.clone()), (i == 0).then(|| abort.clone()), Some(format!("card{i}")));
        let (clock, round, events) = (clock.clone(), round.clone(), starts.clone());
        tokio::spawn(async move {
            while clock.now() < round["from"].as_i64().unwrap_or(0) {
                Stepped::asleep(&clock.working).await;
            }
            for command in list(&round["commands"]) {
                let name = command[0].as_str().unwrap_or("");
                let held = waiter.wait(name).await;
                lock(&events).push(json!({ "start": name, "at": clock.now() }));
                let until = clock.now() + command[1].as_i64().unwrap_or(0);
                while clock.now() < until {
                    Stepped::asleep(&clock.working).await;
                }
                drop(held);
            }
        });
    }
    Stepped::settle().await;
    let step = q["stepMs"].as_i64().unwrap_or(5_000);
    while clock.now() < q["untilMs"].as_i64().unwrap_or(0) {
        if q["abortAt"].as_i64().is_some_and(|at| clock.now() >= at) {
            abort.cancel();
        }
        clock.step(step).await;
        let waiting = json!(brakes.memory_waiting());
        let mut events = lock(&host.events);
        if events.iter().rev().find_map(|e| e.get("waiting")) != Some(&waiting) {
            events.push(json!({ "waiting": waiting }));
        }
    }
    let (events, starts) = (lock(&host.events).clone(), lock(&starts).clone());
    json!({ "events": events, "starts": starts, "holds": brakes.memory_brake_holds(Some(&floor)) })
}

fn freezable(v: &Value) -> Arc<FreezableRun> {
    let run = FreezableRun {
        id: text(&v["id"]).unwrap_or_default(),
        pid: v["pid"].as_u64().unwrap_or(0) as u32,
        name: text(&v["name"]).unwrap_or_default(),
        task_id: text(&v["taskId"]),
        started_at: v["startedAt"].as_i64().unwrap_or(0),
        round_started_at: v["roundStartedAt"].as_i64(),
        commit: text(&v["commit"]),
        ..FreezableRun::default()
    };
    if let Some(kb) = v["treeKB"].as_f64() {
        run.set_tree_kb(kb);
    }
    Arc::new(run)
}

fn swap_brake(q: &Value) -> Value {
    let host = Arc::new(Host::default());
    let brakes = Brakes::new(host.clone());
    let clock = Arc::new(AtomicI64::new(0));
    let (killed, noted, now) = (host.events.clone(), host.events.clone(), clock.clone());
    let mut brake = SwapBrake::new(
        brakes.clone(),
        SwapBrakeDeps {
            kill: Box::new(move |pid| lock(&killed).push(json!({ "kill": pid }))),
            note: Box::new(move |task, note| {
                lock(&noted).push(json!({ "note": [task, note] }));
                Err("not written".into())
            }),
            now: Box::new(move || now.load(Ordering::SeqCst)),
        },
    );
    for t in list(&q["ticks"]) {
        if let Some(task) = t["forget"].as_str() {
            brakes.forget_delivery(task);
            continue;
        }
        if let Some(task) = t["round"].as_str() {
            let cut = brakes.check_interrupted(Some(task)).err().map(|e| e.to_string());
            lock(&host.events).push(json!({ "round": cut }));
            continue;
        }
        clock.store(t["now"].as_i64().unwrap_or(0), Ordering::SeqCst);
        let runs: Vec<_> = list(&t["runs"]).iter().map(freezable).collect();
        let out = brake.tick(&typed(&t["swap"]), &runs, t["foreign"].as_i64());
        let counts: Vec<_> = runs.iter().map(|r| brakes.delivery_interruptions(r.task_id.as_deref().unwrap_or(""), r.commit.as_deref())).collect();
        lock(&host.events).push(json!({ "tick": [out.interrupted, out.skipped.map(SwapSkip::as_str)], "counts": counts }));
    }
    let events = lock(&host.events).clone();
    json!(events)
}

// ---- the gate ----

type Orders = Arc<Mutex<HashMap<String, mpsc::UnboundedSender<(String, Value)>>>>;

/// A round that does what it is told.
async fn told(name: String, lane: ChecksLane, events: Events, orders: Orders) -> Result<Option<ChecksVerdict>, RunFailure> {
    lock(&events).push(json!({ "ran": name }));
    let (tx, mut rx) = mpsc::unbounded_channel();
    lock(&orders).insert(name, tx);
    loop {
        let order = tokio::select! {
            order = rx.recv() => order,
            _ = lane.signal.cancelled() => return Err(RunFailure::Failed("aborted".into())),
        };
        let Some((what, arg)) = order else { return Ok(None) };
        match what.as_str() {
            "release" => lane.release(),
            "ok" => return Ok(Some(ChecksVerdict { ok: arg == true, comment: "said".into() })),
            "swap" => return Err(ChecksInterrupted(InterruptReason::Swap).into()),
            "shutdown" => return Err(ChecksInterrupted(InterruptReason::Shutdown).into()),
            "boom" => return Err(RunFailure::Failed("boom".into())),
            _ => return Ok(None),
        }
    }
}

async fn gate(q: &Value) -> Value {
    let host = Arc::new(Host::default());
    let clock = Arc::new(AtomicI64::new(0));
    let now = clock.clone();
    let gate = ChecksGate::with_clock(host.clone(), q["maxConcurrent"].as_u64().unwrap_or(1) as usize, 1000, move || now.load(Ordering::SeqCst));
    let orders = Orders::default();
    let mut out = Vec::new();
    for a in list(&q["actions"]) {
        let key = a[1].as_str().unwrap_or("").to_string();
        let mut got = Value::Null;
        match a[0].as_str().unwrap_or("") {
            "leg" => {
                let (events, orders, name) = (host.events.clone(), orders.clone(), key.clone());
                got = match gate.leg(&key, a[2].as_str(), 30, move |lane| told(name, lane, events, orders)).await {
                    ChecksLeg::Verdict(v) => json!({ "ok": v.ok, "comment": v.comment }),
                    ChecksLeg::Pending => json!({ "pending": true }),
                    ChecksLeg::Interrupted(r) => json!({ "interrupted": true, "reason": r.as_str() }),
                    ChecksLeg::Nothing => Value::Null,
                };
            }
            "tell" => {
                if let Some(tx) = lock(&orders).get(&key) {
                    let _ = tx.send((text(&a[2]).unwrap_or_default(), a[3].clone()));
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            "cancel" => gate.cancel(&key).await,
            "forget" => gate.forget(&key),
            "advance" => {
                clock.fetch_add(a[1].as_i64().unwrap_or(0), Ordering::SeqCst);
            }
            _ => {}
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
        let keys: Vec<_> = list(&q["keys"]).iter().filter_map(text).map(|k| json!([gate.is_running(&k), gate.is_off_lane(&k), gate.verdict_for(&k, Some("c1"))])).collect();
        let events = std::mem::take(&mut *lock(&host.events));
        out.push(json!({ "got": got, "count": gate.running_count(), "keys": keys, "events": events }));
    }
    json!(out)
}

// ---- the review sweep ----

struct Review {
    events: Events,
    legs: Mutex<VecDeque<Value>>,
    q: Value,
    store: Mutex<HashMap<String, RemeasureRecord>>,
}

impl Review {
    fn say(&self, event: Value) {
        lock(&self.events).push(event);
    }
}

impl ReviewDesk for Review {
    fn run_checks_gate(&self, id: &str, project: &str, leg_ms: i64, first: bool) -> BoxFuture<Result<ChecksLeg, String>> {
        self.say(json!({ "gate": [id, project, leg_ms, first] }));
        let answer = lock(&self.legs).pop_front().unwrap_or(Value::Null);
        Box::pin(async move {
            Ok(match answer.as_str().unwrap_or("") {
                "pending" => ChecksLeg::Pending,
                "swap" => ChecksLeg::Interrupted(InterruptReason::Swap),
                "ok" | "red" => ChecksLeg::Verdict(ChecksVerdict { ok: answer == "ok", comment: "said".into() }),
                "throw" => return Err("gate failed".into()),
                _ => ChecksLeg::Nothing,
            })
        })
    }
    fn capture_delivery(&self, id: &str) -> BoxFuture<Result<(), String>> {
        self.say(json!({ "capture": id }));
        let fails = self.q["fails"] == "capture";
        Box::pin(async move { if fails { Err("capture failed".into()) } else { Ok(()) } })
    }
    fn node_measure(&self, id: &str) -> BoxFuture<Result<(), String>> {
        self.say(json!({ "node": id }));
        Box::pin(async { Ok(()) })
    }
    fn bounce_red(&self, project: &str, id: &str) -> BoxFuture<Result<bool, String>> {
        self.say(json!({ "bounceRed": [project, id] }));
        let red = self.q["red"] == true;
        Box::pin(async move { Ok(red) })
    }
    fn after_delivery(&self, project: &str, id: &str) -> BoxFuture<Result<(), String>> {
        self.say(json!({ "after": [project, id] }));
        Box::pin(async { Ok(()) })
    }
    fn bounce_with_reason(&self, project: &str, id: &str, why: &str, no_outcome: bool) -> Result<bool, String> {
        self.say(json!({ "bounce": [project, id, why, no_outcome] }));
        Ok(self.q["bounceRefused"] != true)
    }
    fn return_conflict(&self, project: &str, id: &str) -> BoxFuture<Result<bool, String>> {
        self.say(json!({ "returnConflict": [project, id] }));
        let refused = self.q["bounceRefused"] == true;
        Box::pin(async move { Ok(!refused) })
    }
    fn review_pr_mergeable(&self, _: &str, _: &str) -> BoxFuture<Option<String>> {
        let state = text(&self.q["mergeable"]);
        Box::pin(async move { state })
    }
    fn reviewer_covers(&self, _: &str) -> bool {
        self.q["covers"] == true
    }
    fn github_ci_green(&self, _: &SweepTask) -> BoxFuture<bool> {
        let green = self.q["ciGreen"] == true;
        Box::pin(async move { green })
    }
    fn ask_person(&self, id: &str, project: &str, question: &str) -> Result<(), String> {
        self.say(json!({ "ask": [id, project, question] }));
        Ok(())
    }
    fn task(&self, id: &str) -> Option<SweepTask> {
        let state = text(&self.q["after"])?;
        Some(SweepTask { id: id.into(), project_id: "after".into(), checks_state: Some(state), ..SweepTask::default() })
    }
    fn broadcast_updated(&self, project: &str, id: &str) {
        self.say(json!({ "broadcast": [project, id] }));
    }
    fn no_outcome_message(&self, commit: &str, tries: i64) -> String {
        let short: String = commit.chars().take(8).collect();
        format!("La barra non ha dato un esito su `{short}` dopo {tries} misure. Leggi l'ultima riga dei check nel thread, correggi ciò che la blocca (o consegna un commit nuovo) e rimetti in review con update_task(status=\"review\").")
    }
    fn remeasure(&self, id: &str) -> Result<Option<RemeasureRecord>, String> {
        Ok(lock(&self.store).get(id).cloned())
    }
    fn set_remeasure(&self, id: &str, record: &RemeasureRecord) -> Result<(), String> {
        self.say(json!({ "store": [id, record.commit, record.at, record.tries] }));
        lock(&self.store).insert(id.into(), record.clone());
        Ok(())
    }
    fn warn(&self, line: &str) {
        self.say(json!({ "log": line }));
    }
}

async fn sweep(q: &Value) -> Value {
    let clock = Arc::new(AtomicI64::new(q["now"].as_i64().unwrap_or(0)));
    let review = Arc::new(Review { events: Events::default(), legs: Mutex::new(list(&q["legs"]).iter().cloned().collect()), q: q.clone(), store: Mutex::default() });
    let task: SweepTask = typed(&q["task"]);
    if q["record"].is_object() {
        lock(&review.store).insert(task.id.clone(), typed(&q["record"]));
    }
    let now = clock.clone();
    let sweep = ReviewSweep::with_clock(review.clone(), 1, move || now.load(Ordering::SeqCst));
    let slot = || review.say(json!({ "slot": [sweep.has_free_slot(), sweep.is_measuring(&task.id)] }));
    for a in list(&q["actions"]) {
        let mut result = Value::Null;
        match a[0].as_str().unwrap_or("") {
            "remeasure" => {
                let measuring = sweep.remeasure_in_review(task.clone());
                slot();
                if let Err(e) = measuring.await {
                    result = json!({ "error": e });
                }
                slot();
            }
            "probe" => result = sweep.probe_conflict(&task).await.map_or_else(|e| json!({ "error": e }), |b| json!(b)),
            _ => {
                clock.fetch_add(a[1].as_i64().unwrap_or(0), Ordering::SeqCst);
            }
        }
        review.say(json!({ "result": result }));
    }
    let events = lock(&review.events).clone();
    json!(events)
}

// ---- a round of real commands ----

async fn round(q: &Value) -> Value {
    let host = Arc::new(Host { tree_kb: q["treeKB"].as_f64(), ..Host::default() });
    let brakes = Brakes::new(host.clone());
    let abort = Cancel::default();
    if q["abortAt"] == 0 {
        abort.cancel();
    }
    let after = |ms: &Value| ms.as_u64().filter(|ms| *ms > 0).map(Duration::from_millis);
    if let Some(wait) = after(&q["abortAt"]) {
        let abort = abort.clone();
        tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            abort.cancel();
        });
    }
    if let Some(wait) = after(&q["stopAt"]) {
        let (brakes, events) = (brakes.clone(), host.events.clone());
        tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            let n = brakes.stop_review_checks().await;
            lock(&events).push(json!({ "stopped": n }));
        });
    }
    if let Some((wait, long)) = after(&q["freeze"][0]).zip(after(&q["freeze"][1])) {
        let host = host.clone();
        tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            let runs = host.freezable_runs();
            runs.iter().for_each(|r| r.frozen());
            tokio::time::sleep(long).await;
            runs.iter().for_each(|r| r.thawed());
        });
    }
    let (events, stepped) = (host.events.clone(), host.events.clone());
    let opts = RoundOpts {
        on_step: Some(Arc::new(move |i, state| lock(&stepped).push(json!({ "step": [i, state] })))),
        cwd: PathBuf::from(q["cwd"].as_str().unwrap_or(".")),
        timeout_ms: q["timeoutMs"].as_i64(),
        signal: Some(abort),
        task_id: text(&q["taskId"]),
        commit: Some("c1".into()),
        tree_sample_ms: Some(20),
        on_progress: Some(Arc::new(move |run, i, total| lock(&events).push(json!({ "progress": [run.name, i, total] })))),
        ..RoundOpts::default()
    };
    let result = run_review_checks(&brakes, &checks_of(q), opts).await;
    let mut out = match result {
        Ok(runs) => json!({ "runs": runs }),
        Err(e) => json!({ "interrupted": e.to_string() }),
    };
    out["events"] = json!(lock(&host.events).clone());
    out["live"] = json!(host.freezable_runs().len());
    out["peak"] = json!(*lock(&host.peak));
    out
}

async fn answer(q: &Value) -> Result<Value, Box<dyn std::error::Error>> {
    let words = Host::default();
    let raw = q["raw"].as_str();
    let cwd = Path::new(q["cwd"].as_str().unwrap_or("."));
    Ok(match q["op"].as_str().unwrap_or("") {
        "parse" => json!(parse_review_checks(&words, raw)),
        "serialize" => json!(serialize_review_checks(&words, &checks_of(q))),
        "rails" => json!(static_rails_check()),
        "tail" => json!(failure_tail(raw.unwrap_or(""))),
        "column" => json!([parse_checks_json(raw), parse_checks_progress(raw), parse_checks_ci(raw)]),
        "say" => {
            let runs: Vec<CheckRun> = list(&q["runs"]).iter().map(typed).collect();
            let expected = q["expected"].as_u64().map(|n| n as usize);
            json!([
                checks_verdict(&runs, expected).as_str(),
                format_checks_comment(&words, &runs, q["commit"].as_str()),
                format_checks_thread_summary(&words, &runs),
                unmeasured_delegated_to_queue(&words, &runs, expected.unwrap_or(0), queue_of(q)),
                queue_skips_realign(queue_of(q)),
            ])
        }
        "wait" => json!(format_checks_wait(&words, q["done"].as_i64(), &checks_of(q), q["total"].as_i64().unwrap_or(0), q["elapsedMs"].as_i64().unwrap_or(0))),
        "checkout" => json!([own_review_checks(cwd), has_touched_tests(cwd), is_mac_only_diff(cwd, &["origin/main", "main"])]),
        "clamp" => json!(clamp_leg_ms(&q["raw"])),
        "constants" => json!([touched_tests_check(), QUEUE_DELEGATED_NOTE, CHECKS_LEG_MS]),
        "stream" => stale_stream(q),
        "regenerate" => {
            let of = |name: &str, otherwise: usize| q["limits"][name].as_u64().map_or(otherwise, |n| n as usize);
            let own = EvidenceLimits::default();
            let limits = EvidenceLimits { max_calls: of("maxCalls", own.max_calls), max_chars: of("maxChars", own.max_chars) };
            json!(regeneration_prompt_block(list(&q["calls"]), limits, &result_text))
        }
        "decision" => decision(q),
        "bounce" => bounce(q)?,
        "hold" => hold(q)?,
        "lights" => lights(q),
        "notes" => stale_notes(q),
        "waiter" => waiter(q).await,
        "swap" => swap_brake(q),
        "gate" => gate(q).await,
        "order" => json!(order_for_sweep(list(&q["tasks"]).iter().map(typed).collect()).iter().map(|t| json!([t.id, unmeasured_in_review(t)])).collect::<Vec<_>>()),
        "sweep" => sweep(q).await,
        "round" => round(q).await,
        other => return Err(format!("unknown question {other}").into()),
    })
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // One thread: the steps of a scenario happen in the order they are written.
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let questions: Value = serde_json::from_str(&line?)?;
        let answers: Vec<Value> = runtime.block_on(async {
            let mut answers = Vec::new();
            for q in list(&questions) {
                answers.push(answer(q).await.unwrap_or_else(|e| json!({ "failed": e.to_string() })));
            }
            answers
        });
        writeln!(out, "{}", json!(answers))?;
        out.flush()?;
    }
    Ok(())
}
