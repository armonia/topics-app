//! Parity driver of the `processes` area: one JSON request per line
//! (`{"fn", "args"}`), one JSON answer per line, for `parity/processes.test.ts`.

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_fleet::api::processes::{self as api, SpawnOptions};
use topics_server_fleet::ports::processes::{BoxFuture, Capture, OrphanScan, Priority, Runner};
use topics_server_fleet::processes::{exit_wake, liveness, misc, pty_bridge, reaper, reaper_rules, tree, wait};

fn text(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn strings(v: &Value) -> Vec<String> {
    list(v).iter().map(text).collect()
}

fn pid(v: &Value) -> u32 {
    v.as_u64().unwrap_or(0) as u32
}

fn pids(v: &Value) -> Vec<u32> {
    list(v).iter().map(pid).collect()
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// An object keyed by pid.
fn by_pid(v: &Value) -> impl Iterator<Item = (u32, &Value)> {
    v.as_object().into_iter().flatten().filter_map(|(k, v)| Some((k.parse().ok()?, v)))
}

fn signal_name(signal: api::Signal) -> String {
    format!("SIG{}", format!("{signal:?}").to_uppercase())
}

fn facts(v: &Value) -> reaper_rules::Facts {
    reaper_rules::Facts {
        rows: reaper_rules::parse_ps_rows(&text(&v["ps"])),
        own_pid: pid(&v["ownPid"]),
        own_uid: pid(&v["ownUid"]),
        tracked_pids: pids(&v["trackedPids"]),
        protected_ports: list(&v["protectedPorts"]).iter().map(|p| pid(p) as u16).collect(),
        listeners: list(&v["listeners"]).iter().map(|l| (pid(&l["pid"]), pid(&l["port"]) as u16)).collect(),
        settings: reaper_rules::parse_settings(v["settings"].as_str()),
    }
}

fn cwd_of(v: &Value) -> HashMap<u32, bool> {
    by_pid(&v["cwdExists"]).map(|(k, v)| (k, v.as_bool().unwrap_or(true))).collect()
}

fn tcp_of(v: &Value) -> HashMap<u32, u64> {
    by_pid(&v["establishedTcp"]).map(|(k, v)| (k, v.as_u64().unwrap_or(0))).collect()
}

fn targets(t: &[reaper_rules::Target]) -> Value {
    t.iter().map(|t| json!({ "pid": t.pid, "command": t.command, "reason": t.reason, "detail": t.detail })).collect()
}

struct FakeReaper {
    world: Value,
    pass: Mutex<usize>,
    events: Mutex<Vec<String>>,
}

impl reaper::Deps for &FakeReaper {
    fn settings(&self) -> reaper_rules::Settings {
        reaper_rules::parse_settings(self.world["settings"].as_str())
    }
    async fn snapshot(&self) -> Option<String> {
        self.world["ps"].as_str().map(str::to_string)
    }
    fn own_pid(&self) -> u32 {
        pid(&self.world["ownPid"])
    }
    fn own_uid(&self) -> u32 {
        pid(&self.world["ownUid"])
    }
    fn tracked_pids(&self) -> Vec<u32> {
        pids(&self.world["trackedPids"])
    }
    fn protected_ports(&self) -> Vec<u16> {
        facts(&self.world).protected_ports
    }
    async fn listeners(&self) -> Vec<(u32, u16)> {
        facts(&self.world).listeners
    }
    async fn cwd_exists(&self, _pids: &[u32]) -> HashMap<u32, bool> {
        cwd_of(&self.world)
    }
    async fn established_tcp(&self, _pids: &[u32]) -> HashMap<u32, u64> {
        tcp_of(&self.world)
    }
    async fn swap_percent(&self) -> Option<f64> {
        let mut pass = lock(&self.pass);
        let v = self.world["swap"][*pass].as_f64();
        *pass += 1;
        v
    }
    fn kill(&self, pid: u32, signal: api::Signal) -> bool {
        if pids(&self.world["gone"]).contains(&pid) {
            return false;
        }
        lock(&self.events).push(format!("kill {pid} {}", signal_name(signal)));
        true
    }
    async fn still_same(&self, pid: u32, _command: &str) -> bool {
        pids(&self.world["stubborn"]).contains(&pid)
    }
    async fn sleep(&self, _time: Duration) {}
    fn grace(&self) -> Duration {
        Duration::ZERO
    }
    fn log(&self, line: &str) {
        lock(&self.events).push(line.to_string());
    }
}

struct FakeTree {
    world: Value,
    reads: Mutex<usize>,
    signals: Arc<Mutex<Vec<Value>>>,
}

impl tree::KillTree for FakeTree {
    async fn descendants(&self, _pid: u32) -> Option<Vec<u32>> {
        self.world["descendants"].as_array().map(|a| a.iter().map(pid).collect())
    }
    async fn start_times(&self, _pids: &[u32]) -> HashMap<u32, String> {
        let mut reads = lock(&self.reads);
        let v = &self.world["startTimes"][*reads];
        *reads += 1;
        by_pid(v).map(|(k, v)| (k, text(v))).collect()
    }
    fn signal(&self, pid: i64, signal: api::Signal) {
        lock(&self.signals).push(json!([pid, signal_name(signal)]));
    }
}

struct Script {
    slices: VecDeque<Value>,
    now: i64,
}

struct FakeClock<'a>(&'a Mutex<Script>);

impl wait::Clock for FakeClock<'_> {
    fn now_ms(&mut self) -> i64 {
        lock(self.0).now
    }
    async fn sleep(&mut self, ms: u64) {
        lock(self.0).now += ms as i64;
    }
}

struct FakeProbe {
    world: Value,
    listings: Mutex<usize>,
}

impl liveness::Probe for FakeProbe {
    fn reachable(&self, pid: u32) -> bool {
        !pids(&self.world["dead"]).contains(&pid)
    }
    fn has_proc_state(&self) -> bool {
        self.world["procState"].is_object()
    }
    fn proc_state(&self, pid: u32) -> Option<char> {
        self.world["procState"][pid.to_string()].as_str().and_then(|s| s.chars().next())
    }
    async fn ps_states(&self, _pids: &[u32]) -> Option<HashMap<u32, String>> {
        let mut n = lock(&self.listings);
        let v = &self.world["listings"][*n];
        *n += 1;
        v.is_object().then(|| by_pid(v).map(|(k, v)| (k, text(v))).collect())
    }
}

/// Answers `run` from a table keyed by the command line.
struct FakeRunner(Value);

impl Runner for FakeRunner {
    fn run<'a>(&'a self, command: &'a str, args: &'a [&'a str], _timeout: Duration) -> BoxFuture<'a, Result<String, String>> {
        let key = format!("{command} {}", args.join(" "));
        Box::pin(async move { self.0[&key].as_str().map(str::to_string).ok_or_else(|| "failed".into()) })
    }
}

struct FixedCapture(Option<String>);

impl Capture for FixedCapture {
    fn capture<'a>(&'a self, _argv: &'a [&'a str], _timeout: Duration, _env: &'a [(&'a str, &'a str)]) -> BoxFuture<'a, Option<String>> {
        Box::pin(async move { self.0.clone() })
    }
}

#[derive(Default)]
struct Demoted(Mutex<Vec<u32>>);

impl Priority for Demoted {
    fn agent_nice(&self) -> i64 {
        15
    }
    fn lower_priority(&self, pid: u32) {
        lock(&self.0).push(pid);
    }
}

fn exit_facts(v: &Value) -> api::ExitFacts {
    api::ExitFacts {
        process_id: text(&v["processId"]),
        topic_id: text(&v["topicId"]),
        label: text(&v["label"]),
        exit_code: v["exitCode"].as_i64(),
        timed_out_after_minutes: v["timedOutAfterMinutes"].as_i64(),
        started_at: None,
        duration_ms: v["durationMs"].as_i64().unwrap_or(0),
        lines: strings(&v["lines"]),
    }
}

fn sorted(mut v: Vec<u32>) -> Vec<u32> {
    v.sort_unstable();
    v
}

async fn answer(name: &str, a: &Value) -> Value {
    match name {
        "shellExecText" => json!(api::shell_exec_text(&text(&a[0]))),
        "killLog" => json!(api::format_terminal_kill_log(&text(&a[0]["sessionId"]), &text(&a[0]["reason"]), &text(&a[0]["caller"]), a[0]["detail"].as_str())),
        "recordedExitCode" => json!(api::recorded_exit_code(&a[0], a[1].as_bool().unwrap_or(false))),
        "parsePsRows" => reaper_rules::parse_ps_rows(&text(&a[0]))
            .iter()
            .map(|r| json!({ "pid": r.pid, "ppid": r.ppid, "uid": r.uid, "elapsedSec": r.elapsed_sec, "cpuPercent": r.cpu_percent, "rssKb": r.rss_kb, "command": r.command }))
            .collect(),
        "parseElapsed" => json!(reaper_rules::parse_elapsed(&text(&a[0]))),
        "parseSettings" => api::parse_process_reaper_settings(a[0].as_str()).to_json(),
        "normalizeSetting" => json!(api::normalize_process_reaper_setting(&text(&a[0]))),
        "plan" => {
            let f = facts(&a[0]);
            let m = reaper_rules::Measured { cwd_exists: cwd_of(&a[0]), established_tcp: tcp_of(&a[0]), swap_samples: list(&a[0]["swapSamples"]).iter().map(Value::as_f64).collect() };
            json!({ "shield": sorted(reaper_rules::protected_pids(&f).into_iter().collect()), "targets": targets(&reaper_rules::plan(&f, &m)) })
        }
        "reaperPasses" => {
            let fake = FakeReaper { world: a[0].clone(), pass: Mutex::new(0), events: Mutex::default() };
            let mut r = reaper::Reaper::new(&fake);
            let mut results = Vec::new();
            for _ in 0..a[1].as_u64().unwrap_or(1) {
                let p = r.pass().await;
                results.push(json!({ "status": p.status, "targets": targets(&p.targets), "terminated": p.terminated, "forced": p.forced }));
            }
            let events = lock(&fake.events).clone();
            json!({ "results": results, "events": events })
        }
        "parseLsofCwd" => reaper::parse_lsof_cwd(&text(&a[0])).into_iter().map(|(p, path)| json!([p, path])).collect(),
        "bridgeElapsed" => json!(pty_bridge::parse_elapsed(&text(&a[0]))),
        "bridgeImplementation" => json!(pty_bridge::implementation_from_process(&text(&a[0]), &text(&a[1]))),
        "identifyBridge" => {
            let runner = FakeRunner(a[0].clone());
            let found = api::identify_bridge_process(&runner, "lsof", &text(&a[1]), pid(&a[2]), a[3].as_i64(), false).await;
            json!(found.map(|f| json!({ "pid": f.pid, "implementation": f.implementation, "startedAt": f.started_at })))
        }
        "clampWaitTimeout" => json!(api::clamp_wait_timeout(&a[0])),
        "compileUntil" => match api::compile_until(&a[0]) {
            Ok(Some(re)) => json!({ "matches": strings(&a[1]).iter().map(|s| re.find(s).is_some()).collect::<Vec<_>>() }),
            Ok(None) => json!({ "none": true }),
            Err(why) => json!({ "error": why.split(" (").next() }),
        },
        "awaitProcess" => {
            let script = Mutex::new(Script { slices: list(&a[0]["slices"]).to_vec().into(), now: 0 });
            let until = a[0]["until"].as_str().and_then(|u| api::compile_until(&json!(u)).ok().flatten());
            let read = |_| {
                let mut s = lock(&script);
                let v = if s.slices.len() > 1 { s.slices.pop_front().unwrap_or_default() } else { s.slices.front().cloned().unwrap_or_default() };
                api::WaitSlice {
                    output: text(&v["output"]),
                    pending: v["pending"].as_str().map(str::to_string),
                    offset: v["offset"].as_u64().unwrap_or(0),
                    done: v["done"].as_bool().unwrap_or(false),
                    status: text(&v["status"]),
                    exit_code: v["exitCode"].as_i64(),
                    truncated_lines: v["truncatedLines"].as_u64().unwrap_or(0),
                }
            };
            let timeout = a[0]["timeoutMs"].as_u64().unwrap_or(0);
            api::await_process(read, 0, until.as_ref(), timeout, api::WAIT_POLL_MS, &mut FakeClock(&script)).await.to_json()
        }
        "procStatState" => json!(liveness::proc_stat_state(&text(&a[0])).map(String::from)),
        "liveness" => {
            let l = liveness::PidLiveness::new(FakeProbe { world: a[0].clone(), listings: Mutex::new(0) });
            let mut out = Vec::new();
            for step in list(&a[1]) {
                out.push(match step["alive"].as_u64() {
                    Some(p) => json!(l.is_pid_alive(p as u32)),
                    None => json!(l.live_pids(&pids(&step["live"])).await),
                });
            }
            json!(out)
        }
        "parseNiceTable" => misc::parse_nice_table(&text(&a[0])).iter().map(|r| json!({ "pid": r.pid, "ppid": r.ppid, "nice": r.nice })).collect(),
        "niceSweep" => {
            let demoted = Demoted::default();
            let n = api::sweep_fleet_nice(&pids(&a[1]), &FixedCapture(a[0].as_str().map(str::to_string)), &demoted).await;
            let pids = lock(&demoted.0).clone();
            json!({ "count": n, "demoted": pids })
        }
        "processExitText" => json!(api::process_exit_text(&exit_facts(&a[0]))),
        "processExitLastLine" => json!(api::process_exit_last_line(&strings(&a[0]))),
        "wakeOwedAtExit" => json!(exit_wake::wake_owed_at_exit(
            a[0]["wake"].as_bool().unwrap_or(false),
            a[0]["topicId"].as_str(),
            a[0]["stopped"].as_bool().unwrap_or(false),
            a[0]["watchedBySession"].as_bool().unwrap_or(false)
        )),
        "spawnMetrics" => {
            for e in list(&a[0]) {
                api::record_server_spawn(&text(&e["kind"]), &text(&e["cause"]), e["at"].as_i64());
            }
            api::server_spawn_counts(a[1].as_i64())
        }
        "runBounded" => {
            let o = &a[1];
            let options = SpawnOptions {
                cwd: o["cwd"].as_str().map(Into::into),
                env: o["env"].as_object().map(|m| m.iter().map(|(k, v)| (k.clone(), text(v))).collect()),
                stdin_data: o["stdinData"].as_str().map(|s| s.as_bytes().to_vec()),
                timeout: Duration::from_millis(o["timeoutMs"].as_u64().unwrap_or(30_000)),
                grace: o["graceMs"].as_u64().map(Duration::from_millis),
            };
            let r = api::run_bounded(&strings(&a[0]), options).await;
            json!({ "stdout": r.stdout, "stderr": r.stderr, "exitCode": r.exit_code, "timedOut": r.timed_out, "spawnFailed": r.spawn_failed, "spawnError": r.spawn_error })
        }
        "killTree" => {
            let signals = Arc::new(Mutex::new(Vec::new()));
            let fake = FakeTree { world: a[0].clone(), reads: Mutex::new(0), signals: signals.clone() };
            if let Some(task) = tree::kill_process_tree_with(pid(&a[1]), Duration::ZERO, fake, a[2].as_bool().unwrap_or(false)).await {
                let _ = task.await;
            }
            let signals = lock(&signals).clone();
            json!(signals)
        }
        "descendants" => json!(sorted(api::descendant_pids(pid(&a[0]), true).await.into_iter().collect())),
        "startTimes" => {
            let found = api::pid_start_times(&pids(&a[0])).await;
            sorted(found.keys().copied().collect()).into_iter().map(|p| json!([p, found[&p]])).collect()
        }
        "killRealTree" => {
            api::kill_process_tree(pid(&a[0]), Duration::from_millis(200), true).await;
            json!(true)
        }
        "probe" => {
            let r = api::probe_binary_path(&text(&a[0])).await;
            let mut out = json!({ "available": r.available });
            if let Some(path) = r.path {
                out["path"] = path.into();
            }
            if let Some(version) = r.version {
                out["version"] = version.into();
            }
            out
        }
        "formatCensus" => {
            let scan = OrphanScan {
                examined: a[0]["examined"].as_u64().unwrap_or(0) as usize,
                orphans: strings(&a[0]["orphans"]),
                spared_reasons: a[0]["sparedReasons"].as_object().into_iter().flatten().map(|(k, v)| (k.clone(), v.as_u64().unwrap_or(0))).collect(),
            };
            json!(api::format_census(&scan, a[0]["uiStateRows"].as_u64().unwrap_or(0) as usize))
        }
        "watches" => {
            let one = api::open_watch("p1", "label", Some("ready"), Some("s1"), 1_000, Some(0));
            let _two = api::open_watch("p1", "other", None, None, 1_000, Some(5));
            let mut out = vec![json!(api::watches_for_process("p1")), json!(api::is_watched_by_session("p1", "s1"))];
            out.push(json!(one.expires_at.clone()));
            api::close_watches_of_session("s1");
            out.push(json!(api::watches_for_process("p1")));
            out.push(json!(api::watches_for_process("none")));
            json!(out)
        }
        other => json!({ "unknownFunction": other }),
    }
}

#[tokio::main]
async fn main() {
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let request: Value = serde_json::from_str(&line).unwrap_or_default();
        let result = answer(request["fn"].as_str().unwrap_or_default(), &request["args"]).await;
        let mut out = std::io::stdout().lock();
        if writeln!(out, "{}", topics_server_core::js::stringify(&result)).and_then(|()| out.flush()).is_err() {
            break;
        }
    }
    // Whatever a case left running goes with the driver.
    api::reap_bounded_groups(Some(Duration::from_millis(50)));
}
