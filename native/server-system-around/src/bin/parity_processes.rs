//! Driver of `parity_processes.test.ts`: reads a JSON array of `{op, args}` on
//! stdin and writes the array of answers. The ports are answered from the case.

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::io::Read;
use std::path::Path;

use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_system_around::processes::agent_tool_children as atc;
use topics_server_system_around::processes::{
    bridge, command_redirect, command_runs, command_services as services, command_work, lifecycle_losses, live_terminals as terms, live_work,
    offload_guard, ports::*, probes, run_leftovers, subagent_remote, swap_freeze, system_load,
};

fn from<T: DeserializeOwned>(v: &Value) -> T {
    match serde_json::from_value(v.clone()) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("bad case: {e}: {v}");
            std::process::exit(2)
        }
    }
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}

fn opt(v: &Value) -> Option<&str> {
    v.as_str()
}

struct Frames(RefCell<Vec<Value>>);
impl FramePort for Frames {
    fn broadcast(&self, frame: Value) {
        self.0.borrow_mut().push(frame);
    }
}

struct Shell(Value);
impl ShellTextPort for Shell {
    fn shell_exec_text(&self, command: &str) -> Option<String> {
        self.0.get(command).and_then(|v| v.as_str()).map(str::to_string)
    }
}

struct Files(Value);
impl CommandFilesPort for Files {
    fn read_exit_code(&self, _: &str) -> Option<i64> {
        self.0["exit"].as_i64()
    }
    fn ended_while_away(&self, _: &str, _: &str, _: &str) -> String {
        s(&self.0["ended"]).into()
    }
    fn read_file_end(&self, _: &str, _: usize) -> Option<String> {
        opt(&self.0["log"]).map(str::to_string)
    }
}

/// Empty `messages`: no turn is looked at, and no wake window is closed by a beat.
struct NoTurns;
impl ResumeRulesPort for NoTurns {
    fn last_recent_messages(&self, _: &Connection, _: i64) -> Vec<MessageRow> {
        Vec::new()
    }
    fn previous_conversation_row(&self, _: &Connection, _: &MessageRow) -> Option<MessageRow> {
        None
    }
    fn parse_blocks(&self, _: &MessageRow) -> Value {
        Value::Null
    }
    fn is_background_notice_row(&self, _: &Value) -> bool {
        false
    }
    fn resume_verdict(&self, _: &Connection, _: &MessageRow, _: &Value, _: &str, _: i64) -> String {
        String::new()
    }
    fn beat_closes_window(&self, _: i64, _: Option<&str>, _: &str, _: i64) -> bool {
        false
    }
}

struct Usage;
impl UsagePort for Usage {
    fn read_native_usage(&self, key: &str) -> Option<SessionUsage> {
        (key == "used").then(|| SessionUsage { billable_tokens: 10, cache_read_tokens: 2, cost_usd: Some(0.125) })
    }
    fn measured_context(&self, _: &str, model: Option<&str>) -> Option<ContextSize> {
        model.map(|_| ContextSize { used: 5, size: 9, estimated: true })
    }
    fn find_claude_transcript(&self, _: &str, id: &str) -> Option<String> {
        Some(id.into())
    }
    fn read_transcript(&self, _: &str) -> (SessionUsage, Option<ContextSize>) {
        (SessionUsage::default(), None)
    }
    fn estimate_basis(&self, agent_ms: &[f64]) -> Option<Value> {
        Some(json!(agent_ms))
    }
}

struct Nodes(Value);
impl NodeClientPort for Nodes {
    fn create_run(&self, base: &str, token: &str, _: &Value) -> Result<String, String> {
        Ok(format!("run@{base}:{token}"))
    }
    fn base_url_of(&self, _: &str) -> Option<String> {
        opt(&self.0["baseUrl"]).map(str::to_string)
    }
    fn token_of(&self, _: &str) -> Option<String> {
        opt(&self.0["token"]).map(str::to_string)
    }
}

/// The answers of each program, in the order it is asked: Bun's background read
/// of Terminal.app interleaves with the rest of the scan.
struct Script {
    answers: HashMap<String, VecDeque<Value>>,
    calls: BTreeMap<String, Vec<Value>>,
}
impl terms::Runner for Script {
    fn run(&mut self, file: &str, args: &[&str], _: u64) -> Result<String, terms::RunError> {
        // The program by its name, and no AppleScript source: what both sides ask.
        let name = file.rsplit('/').next().unwrap_or(file);
        let shown: Vec<&str> = args.iter().filter(|a| !a.contains("Terminal")).copied().collect();
        self.calls.entry(name.into()).or_default().push(json!(shown));
        let answer = self.answers.get_mut(name).and_then(VecDeque::pop_front).unwrap_or(Value::Null);
        match answer.get("error") {
            Some(e) => Err(from(e)),
            None => Ok(s(&answer).into()),
        }
    }
}

struct Topics(Value);
impl TopicsTerminalsPort for Topics {
    fn topics(&self) -> Option<Vec<terms::LiveTerminal>> {
        Some(from(&self.0))
    }
    fn topics_screen(&self, id: &str) -> Result<Option<String>, String> {
        Ok((id == "s1").then(|| "screen".into()))
    }
    fn topics_send(&self, id: &str, _: &str) -> bool {
        id == "s1"
    }
}

#[derive(Default)]
struct Changes {
    last: HashMap<String, String>,
    lines: Vec<String>,
}
impl terms::ChangeLog for Changes {
    fn changed(&mut self, key: &str, line: Option<&str>) {
        match line {
            None => {
                self.last.remove(key);
            }
            Some(line) => {
                if self.last.insert(key.into(), line.into()).as_deref() != Some(line) {
                    self.lines.push(line.into());
                }
            }
        }
    }
    fn log(&mut self, line: &str) {
        self.lines.push(line.into());
    }
}

fn live_terminals(a: &Value) -> Value {
    let on = |key: &str| a[key].as_bool().unwrap_or(true);
    let mut service = terms::LiveTerminals::new(on("tmux"), on("terminal"), opt(&a["socket"]).map(str::to_string));
    service.ttl_ms = a["ttl"].as_i64().unwrap_or(2000);
    let mut runner = Script { answers: from(&a["answers"]), calls: BTreeMap::new() };
    let topics = Topics(a["topics"].clone());
    let mut log = Changes::default();
    let mut out = Vec::new();
    for step in from::<Vec<Value>>(&a["steps"]) {
        let now = step["now"].as_i64().unwrap_or(0);
        let here = Topics(step.get("topics").cloned().unwrap_or_else(|| topics.0.clone()));
        let pty = tape::Pty { topics: here, answers: step.clone() };
        let mut outside = terms::Outside { runner: &mut runner, topics: &pty, log: &mut log, now };
        out.push(match s(&step["do"]) {
            "list" => {
                let rows = service.list(step["force"].as_bool().unwrap_or(false), &mut outside);
                let read = service.terminal_app_read();
                if service.refresh_due {
                    service.refresh_terminal_app(&mut outside);
                }
                json!({ "rows": rows, "read": read })
            }
            "screen" => json!(service.screen(s(&step["id"]), &mut outside)),
            _ => match service.send(s(&step["id"]), s(&step["text"]), step["enter"].as_bool().unwrap_or(true), &mut outside) {
                Ok(sent) => json!(sent),
                Err(e) => json!({ "refused": e.0 }),
            },
        });
    }
    json!({ "out": out, "calls": runner.calls, "log": log.lines })
}

#[derive(Default)]
struct World {
    now: i64,
    table: Value,
    footprint: f64,
    sessions: Vec<atc::AgentSessionRef>,
    natives: Vec<atc::NativeCommandRef>,
    roles: atc::GuardRoles,
    lstart: HashMap<i64, String>,
    mute: HashSet<String>,
    peers: Vec<i64>,
    xpc: Vec<i64>,
    stopped: HashSet<i64>,
    in_flight: Option<usize>,
    swap_words: (String, String),
    counts: Vec<(LedgerPidRef, i64)>,
    trace: Vec<Value>,
}

impl FreezerProcesses for World {
    fn process_table(&mut self) -> Option<Vec<atc::PsRow>> {
        (!self.mute.contains("table")).then(|| from(&self.table))
    }
    fn footprint_kb(&mut self, _: i64) -> Option<f64> {
        Some(self.footprint)
    }
    fn resident_kb(&mut self, _: i64) -> Option<f64> {
        Some(self.footprint / 2.0)
    }
    fn lstart_of(&mut self, pids: &[i64]) -> Option<HashMap<i64, String>> {
        (!self.mute.contains("lstart")).then(|| pids.iter().filter_map(|p| Some((*p, self.lstart.get(p)?.clone()))).collect())
    }
    fn stat_of(&mut self, pids: &[i64]) -> Option<BTreeMap<i64, String>> {
        (!self.mute.contains("stat")).then(|| {
            pids.iter().filter(|p| self.lstart.contains_key(p)).map(|p| (*p, if self.stopped.contains(p) { "T" } else { "S" }.into())).collect()
        })
    }
    fn signal(&mut self, pid: i64, stop: bool) {
        self.trace.push(json!(["signal", pid, if stop { "SIGSTOP" } else { "SIGCONT" }]));
        let rows: Vec<atc::PsRow> = from(&self.table);
        let pids = if pid < 0 { atc::group_members(&rows, -pid) } else { vec![pid] };
        for p in pids {
            if stop && !self.mute.contains("unstoppable") {
                self.stopped.insert(p);
            } else {
                self.stopped.remove(&p);
            }
        }
    }
    fn xpc_service_pids(&mut self, _: i64, _: &str, _: &[atc::PsRow]) -> Vec<i64> {
        self.xpc.clone()
    }
    fn outside_peers(&mut self, _: &[i64]) -> Option<Vec<i64>> {
        (!self.mute.contains("peers")).then(|| self.peers.clone())
    }
}

impl LedgerPort for World {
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
        self.counts.iter().find(|(r, _)| r == root).map_or(0, |(_, n)| *n)
    }
    fn bump_count(&mut self, root: &LedgerPidRef, _: i64) -> i64 {
        if let Some(entry) = self.counts.iter_mut().find(|(r, _)| r == root) {
            entry.1 += 1;
            return entry.1;
        }
        self.counts.push((root.clone(), 1));
        1
    }
    fn prune_counts(&mut self, alive: &dyn Fn(i64) -> bool) {
        self.counts.retain(|(r, _)| alive(r.pid));
    }
}

impl MemSignalPort for World {
    fn signed(&self, n: Option<f64>) -> String {
        n.map_or("?".into(), |n| format!("{}{n:.1}", if n >= 0.0 { "+" } else { "" }))
    }
    fn swap_signs(&self, _: &SwapVerdict) -> String {
        self.swap_words.0.clone()
    }
    fn swap_reason_it(&self, _: &SwapVerdict) -> String {
        self.swap_words.1.clone()
    }
}

impl FreezerWorld for World {
    fn now(&self) -> i64 {
        self.now
    }
    fn sessions(&self) -> Vec<atc::AgentSessionRef> {
        self.sessions.clone()
    }
    fn natives(&self) -> Vec<atc::NativeCommandRef> {
        self.natives.clone()
    }
    fn guard_roles(&self, _: &[atc::PsRow]) -> atc::GuardRoles {
        self.roles.clone()
    }
    fn log(&mut self, line: String) {
        self.trace.push(json!(["log", line]));
    }
    fn our_work_in_flight(&self) -> Option<usize> {
        self.in_flight
    }
    fn note(&mut self, task: &str, text: &str) {
        self.trace.push(json!(["note", task, text]));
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

fn freezer(a: &Value) -> Value {
    let mut world = World::default();
    let mut freezer = swap_freeze::SwapFreezer::new();
    let mut out = Vec::new();
    for step in from::<Vec<Value>>(&a["steps"]) {
        // A step carries only what changes in the world.
        world.now = step["now"].as_i64().unwrap_or(world.now);
        if !step["table"].is_null() {
            world.table = step["table"].clone();
        }
        world.footprint = step["footprint"].as_f64().unwrap_or(world.footprint);
        if !step["sessions"].is_null() {
            world.sessions = from(&step["sessions"]);
        }
        if !step["natives"].is_null() {
            world.natives = from(&step["natives"]);
        }
        if !step["roles"].is_null() {
            world.roles = from(&step["roles"]);
        }
        if !step["lstart"].is_null() {
            world.lstart = from::<HashMap<String, String>>(&step["lstart"]).into_iter().filter_map(|(k, v)| Some((k.parse().ok()?, v))).collect();
        }
        if !step["mute"].is_null() {
            world.mute = from(&step["mute"]);
        }
        if !step["peers"].is_null() {
            world.peers = from(&step["peers"]);
        }
        if !step["xpc"].is_null() {
            world.xpc = from(&step["xpc"]);
        }
        if !step["inFlight"].is_null() {
            world.in_flight = step["inFlight"].as_u64().map(|n| n as usize);
        }
        if !step["words"].is_null() {
            world.swap_words = from(&step["words"]);
        }
        let result = match s(&step["do"]) {
            "tick" => {
                let swap: SwapVerdict = from(&step["swap"]);
                let held: HeldMemory = from(&step["held"]);
                freezer.tick(&mut world, &swap, &held, &from(&step["brake"]));
                Value::Null
            }
            "release" => {
                freezer.release(&mut world, s(&step["sessionKey"]));
                Value::Null
            }
            "thawAll" => {
                freezer.thaw_all(&mut world, "shutdown");
                Value::Null
            }
            "freezable" => json!(freezer.freezable_commands(&mut world)),
            _ => Value::Null,
        };
        let session = world.sessions.first().map(|s| s.session_key.clone()).unwrap_or_default();
        out.push(json!({
            "result": result, "trace": std::mem::take(&mut world.trace), "views": freezer.views(),
            "count": freezer.frozen_count(), "gb": freezer.frozen_gb(), "last": freezer.last_action_at(),
            "hold": freezer.is_hold(&session), "ms": freezer.frozen_ms_since(&session, 0, world.now),
        }));
    }
    json!(out)
}

struct Watched {
    listeners: VecDeque<Value>,
    dead: Vec<i64>,
    html: Vec<u16>,
    changed: Vec<String>,
}
impl services::ServiceProbes for Watched {
    fn listeners_of(&mut self, _: &[i64]) -> Option<HashMap<i64, Vec<services::ListenAddress>>> {
        let next = self.listeners.pop_front().unwrap_or(Value::Null);
        let map: Option<HashMap<String, Vec<services::ListenAddress>>> = from(&next);
        Some(map?.into_iter().filter_map(|(k, v)| Some((k.parse().ok()?, v))).collect())
    }
    fn alive(&mut self, pid: i64) -> bool {
        !self.dead.contains(&pid)
    }
    fn on_change(&mut self, row: &services::ServiceRow) {
        self.changed.push(row.process_id.clone());
    }
    fn serves_html(&mut self, a: &services::ListenAddress) -> bool {
        self.html.contains(&a.port)
    }
}

fn database(a: &Value) -> Connection {
    match Connection::open(s(&a["db"])) {
        // `bun:sqlite` leaves the foreign keys off; the bundled SQLite turns them on.
        Ok(db) => {
            let _ = db.pragma_update(None, "foreign_keys", false);
            db
        }
        Err(e) => {
            eprintln!("db: {e}");
            std::process::exit(2)
        }
    }
}

fn runs(a: &Value) -> Value {
    let db = database(a);
    let mut runs = command_runs::CommandRuns::default();
    let frames = Frames(RefCell::default());
    let mut out = Vec::new();
    for step in from::<Vec<Value>>(&a["steps"]) {
        let now = step["now"].as_i64().unwrap_or(0);
        let id = s(&step["id"]);
        out.push(match s(&step["do"]) {
            "insert" => json!(command_runs::insert_run(&db, &from(&step["run"])).is_ok()),
            "close" => json!(command_runs::close_run(&db, id, &from(&step["end"])).unwrap_or(false)),
            "alive" => {
                runs.note_run_alive(&db, id, now);
                Value::Null
            }
            "lastOutput" => json!(command_runs::run_last_output_at(&db, id).ok().flatten()),
            "latest" => json!(command_runs::latest_runs(&db, s(&step["sessionKey"]), s(&step["messageId"])).unwrap_or_default()),
            "registry" => {
                runs.close_registry_run(&db, &frames, &from(&step["row"]), now);
                Value::Null
            }
            _ => {
                runs.close_lost_run(&db, &frames, &Files(step["files"].clone()), &from(&step["run"]), now);
                Value::Null
            }
        });
    }
    json!({ "out": out, "frames": frames.0.into_inner() })
}

struct Sweep {
    table: BTreeMap<i64, run_leftovers::ProcEntry>,
    cwds: BTreeMap<i64, String>,
    killed: Vec<i64>,
}
impl run_leftovers::SweepDeps for Sweep {
    fn table(&mut self) -> BTreeMap<i64, run_leftovers::ProcEntry> {
        self.table.clone()
    }
    fn cwds(&mut self) -> BTreeMap<i64, String> {
        self.cwds.clone()
    }
    fn kill(&mut self, pid: i64) {
        self.killed.push(pid);
    }
    fn describe(&mut self, pid: i64) -> String {
        if pid % 2 == 0 { "yes" } else { "node" }.into()
    }
}

fn numbered<T: DeserializeOwned>(v: &Value) -> BTreeMap<i64, T> {
    from::<BTreeMap<String, T>>(v).into_iter().filter_map(|(k, v)| Some((k.parse().ok()?, v))).collect()
}

async fn acks(a: &Value) -> Value {
    let register = bridge::BridgeCreateAcks::default();
    let mut waits = Vec::new();
    let mut sizes = Vec::new();
    for step in from::<Vec<Value>>(&a["steps"]) {
        let id = s(&step["id"]);
        match s(&step["do"]) {
            "wait" => waits.push(tokio::spawn(register.wait(id, step["ms"].as_u64().unwrap_or(5000)))),
            "settle" => register.settle(id, step["pid"].as_i64().unwrap_or(0)),
            "fail" => register.fail(id, s(&step["error"])),
            "failAll" => register.fail_all(s(&step["error"])),
            "cancel" => register.cancel(id),
            _ => {}
        }
        sizes.push(json!([register.size(), register.has(id)]));
    }
    let mut out = Vec::new();
    for wait in waits {
        // A cancelled wait never settles.
        out.push(match tokio::time::timeout(std::time::Duration::from_millis(400), wait).await {
            Ok(Ok(Ok(pid))) => json!({ "pid": pid }),
            Ok(Ok(Err(e))) => json!({ "error": e }),
            _ => json!("pending"),
        });
    }
    json!({ "out": out, "sizes": sizes })
}

async fn answer(op: &str, a: &Value) -> Value {
    match op {
        "lstart" => json!(atc::parse_lstart(s(a))),
        "claims" => json!(atc::record_claims_process(a[0].as_i64(), opt(&a[1]))),
        "cpu" => json!(atc::parse_cpu_time(s(a))),
        "table" => json!(atc::parse_process_table(s(a))),
        "encode" => json!([atc::encode_as_ps_would(s(a)), atc::ps_needle(s(a)), atc::normalize_command_line(s(a)), atc::decode_shell_quoting(s(a))]),
        "toolRoots" => json!(atc::tool_roots(&from::<Vec<atc::PsRow>>(&a["rows"]), &from::<Vec<_>>(&a["sessions"]), &from::<Vec<_>>(&a["natives"]))),
        "tree" => {
            let rows: Vec<atc::PsRow> = from(&a["rows"]);
            let tree = atc::descendant_pids(&rows, a["pid"].as_i64().unwrap_or(0));
            let guard = atc::guard_set(&rows, &from(&a["roles"]));
            json!({ "tree": tree, "cli": atc::contains_agent_cli(&rows, &tree), "guard": guard.as_slice(), "groups": atc::allowed_groups(&rows, &tree, &guard) })
        }
        "lsofStdout" => json!(probes::parse_lsof_stdout(s(a))),
        "frozenNote" => json!(probes::frozen_note_line(a.as_i64().unwrap_or(0))),
        "peers" => {
            let rows = probes::parse_established_peers(s(&a["text"]));
            let tree: HashSet<i64> = from(&a["tree"]);
            json!({ "rows": rows, "outside": probes::outside_peers_of(&rows, &tree) })
        }
        "launchctl" => json!(probes::parse_launchctl_services(s(a))),
        "app" => json!([probes::install_root_of(s(a)), probes::looks_like_app_executable(s(a))]),
        "xpc" => {
            let commands: BTreeMap<i64, String> = numbered(&a["commands"]);
            let mut attribution = probes::XpcAttribution::default();
            let mut printed = 0;
            let out: Vec<Value> = from::<Vec<Value>>(&a["calls"])
                .iter()
                .map(|call| {
                    let mut print = |_| {
                        printed += 1;
                        s(&a["listing"]).to_string()
                    };
                    let command_of = |pid| commands.get(&pid).cloned();
                    let now = call["now"].as_i64().unwrap_or(0);
                    json!(attribution.service_pids_of(1, s(&call["app"]), now, &mut print, &command_of))
                })
                .collect();
            json!({ "out": out, "printed": printed })
        }
        "pinnedBun" => json!(probes::pinned_bun_path(s(&a["cwd"]), opt(&a["base"]), s(&a["root"]))),
        "capture" => {
            let argv: Vec<String> = from(&a["argv"]);
            let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
            let env: BTreeMap<String, String> = from::<Option<_>>(&a["env"]).unwrap_or_else(|| BTreeMap::from([("CAPTURE_PROBE".into(), "set".into())]));
            let env: Vec<(&str, &str)> = env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
            json!(probes::capture_with_deadline(&argv, a["ms"].as_u64().unwrap_or(2000), &env))
        }
        "watchdog" => {
            let n = |i: usize| a[i].as_i64().unwrap_or(0);
            json!(bridge::bridge_watchdog_step(n(0), n(1), n(2), n(3), bridge::BRIDGE_MUTE_MS, bridge::BRIDGE_ESCALATE_MS))
        }
        "ptyChoose" => json!(bridge::choose_pty_bridge_command(&bridge::PtyBridgeInput {
            enabled: a["enabled"].as_bool().unwrap_or(false),
            override_path: opt(&a["override"]),
            checkout_binary: opt(&a["checkoutBinary"]),
            binary_mtime_ms: a["binaryMtimeMs"].as_f64(),
            newest_source_mtime_ms: a["newestSourceMtimeMs"].as_f64(),
            node_path: s(&a["nodePath"]),
        })),
        "mtime" => json!(bridge::newest_file_mtime(&from::<Vec<std::path::PathBuf>>(a))),
        "acks" => acks(a).await,
        "commandWork" => {
            let rows: Vec<command_work::CommandRow> = from(&a["rows"]);
            let listen: HashMap<String, Vec<services::ListenAddress>> = from(&a["listen"]);
            let of = |id: &str| listen.get(id).cloned();
            let sessions = command_work::command_sessions(&rows, &of);
            let tasks: Vec<_> = sessions.iter().map(|k| command_work::command_tasks(&rows, &of, k)).collect();
            json!({ "sessions": sessions, "tasks": tasks })
        }
        "label" => json!(command_work::command_label(s(&a[0]), a.get(1))),
        "spawned" => json!(command_work::is_topics_spawned(a.as_str())),
        "background" => {
            let frames = Frames(RefCell::default());
            command_work::push_background_changed(&frames, opt(&a["topicId"]), s(&a["sessionKey"]), None);
            json!(frames.0.into_inner())
        }
        "closeClaim" => json!(command_work::close_claim_conflicts(s(a))),
        "redirect" => json!(command_redirect::stdout_target_of(s(&a["command"]), s(&a["cwd"]), s(&a["home"]))),
        "nextDelay" => json!(services::next_watch_delay(a[0].as_u64().unwrap_or(0), a[1].as_bool().unwrap_or(false), a[2].as_bool().unwrap_or(false))),
        "openFirst" => json!(services::open_first(&from::<Vec<_>>(&a["listen"]), &from(&a["pages"]))),
        "commandShort" => json!(services::command_short(s(a))),
        "servicesOver" => {
            let listen: HashMap<String, Vec<services::ListenAddress>> = from(&a["listen"]);
            let of = |id: &str| listen.get(id).cloned();
            let running: Vec<services::ServiceRow> = from(&a["running"]);
            let recent: Vec<services::ServiceRow> = from(&a["recent"]);
            json!({
                "over": services::services_over(&running, &recent, &of, a["now"].as_i64().unwrap_or(0)),
                "processes": services::command_processes_of(&[running, recent].concat(), s(&a["topicId"]), &of),
            })
        }
        "serviceWatch" => {
            let mut watch = services::ServiceWatch::new();
            let mut probes = Watched { listeners: from(&a["listeners"]), dead: from(&a["dead"]), html: from(&a["html"]), changed: vec![] };
            let out: Vec<Value> = from::<Vec<Value>>(&a["passes"])
                .iter()
                .map(|rows| {
                    let rows: Vec<services::ServiceRow> = from(rows);
                    let changed = watch.tick(&rows, &mut probes);
                    let listen: Vec<_> = rows.iter().map(|r| watch.listen_of(&r.process_id)).collect();
                    json!({ "changed": changed, "listen": listen })
                })
                .collect();
            json!({ "out": out, "changed": probes.changed })
        }
        "runs" => runs(a),
        "liveWork" => json!(live_work::live_work_rows(&from(&a["input"]), a["now"].as_i64().unwrap_or(0), a["ttl"].as_i64().unwrap_or(60_000))),
        "weight" => json!(live_work::weight_of(&from(&a["usage"]), from(&a["context"]))),
        "childWeight" => json!([
            live_work::native_child_weight(&Usage, opt(&a["key"]), opt(&a["model"])),
            live_work::cli_child_weight(&Usage, "/w", opt(&a["key"])),
        ]),
        "childEstimate" => json!(live_work::child_estimate(&database(a), &Usage, s(&a["runtime"])).ok().flatten()),
        "parsePs" => json!(system_load::parse_ps(s(a))),
        "loadTop" => {
            let rows = system_load::parse_ps(s(&a["ps"]));
            let groups = system_load::top_groups(&rows, a["server"].as_i64().unwrap_or(0), &from::<Vec<(String, i64)>>(&a["sessions"]), 10);
            json!({ "groups": groups, "line": system_load::load_top_line(a["now"].as_i64().unwrap_or(0), a["load"].as_f64().unwrap_or(0.0), &groups) })
        }
        "offload" => {
            let scripts: HashMap<String, String> = from(&a["scripts"]);
            json!(offload_guard::decide_offload(
                &from(&a["input"]),
                &from(&a["config"]),
                a["load"].as_f64().unwrap_or(0.0),
                &Shell(a["exec"].clone()),
                &|path, _| scripts.get(path).cloned(),
            ))
        }
        "offloadConfig" => json!(offload_guard::parse_offload_guard_config(a)),
        "leftovers" => {
            let mut deps = Sweep { table: numbered(&a["table"]), cwds: numbered(&a["cwds"]), killed: vec![] };
            let found = run_leftovers::sweep_run_leftovers(s(&a["worktree"]), &from::<Vec<i64>>(&a["spare"]), &from::<Vec<i64>>(&a["own"]), &mut deps);
            json!({ "found": found, "killed": deps.killed, "line": run_leftovers::describe_leftovers(&found) })
        }
        "remoteDecision" => json!(subagent_remote::decide_remote_spawn(&from(a))),
        "localPlace" => json!(subagent_remote::local_place_of(&from(a))),
        "remoteRun" => {
            let nodes: Vec<subagent_remote::ChildNodeCandidate> = from(&a["nodes"]);
            let node = subagent_remote::pick_node_for_child(&nodes);
            let started = node.map(|n| match subagent_remote::start_remote_child_run(n, &Value::Null, &Nodes(a.clone())) {
                Ok(Ok(run_id)) => json!({ "ok": true, "runId": run_id }),
                Ok(Err(reason)) => json!({ "ok": false, "reason": reason }),
                Err(error) => json!({ "error": error }),
            });
            json!({ "node": node, "started": started })
        }
        "dbTime" => json!(lifecycle_losses::parse_db_time(a.as_str())),
        "losses" => {
            let breakers = opt(&a["breakers"]).map(Path::new);
            let opts = lifecycle_losses::LossOptions { stale_min: a["staleMin"].as_f64().unwrap_or(0.0), local_machine_id: opt(&a["local"]), breakers_file: breakers };
            match lifecycle_losses::count_losses(&database(a), a["now"].as_i64().unwrap_or(0), &opts, &NoTurns) {
                Ok(losses) => json!(losses),
                Err(e) => json!({ "error": e.to_string() }),
            }
        }
        "uncommitted" => match lifecycle_losses::snapshot_uncommitted(Path::new(s(&a["dir"]))) {
            Ok(snapshot) => {
                let kept = if a["snapshot"].is_null() { snapshot.clone() } else { from(&a["snapshot"]) };
                json!({ "snapshot": snapshot, "lost": lifecycle_losses::lost_uncommitted(&kept, Path::new(s(&a["dir"]))) .unwrap_or_default() })
            }
            Err(error) => json!({ "error": error }),
        },
        "terminals" => live_terminals(a),
        "terminalParsers" => {
            let procs = terms::parse_ps(s(&a["ps"]));
            json!({
                "panes": terms::parse_tmux_panes(s(&a["tmux"])), "tabs": terms::parse_terminal_tabs(s(&a["tabs"])),
                "procs": procs, "cwds": terms::parse_lsof_cwd(s(&a["lsof"])),
                "openers": terms::parse_session_openers(&procs),
                "foreground": terms::parse_foreground(&procs).into_iter().map(|(k, (pid, command))| (k, json!({ "pid": pid, "command": command }))).collect::<BTreeMap<_, _>>(),
            })
        }
        "pickVictim" => {
            let all: Vec<swap_freeze::FreezeCandidate> = from(&a["candidates"]);
            let refs: Vec<&swap_freeze::FreezeCandidate> = all.iter().collect();
            match swap_freeze::pick_victim(&refs, a["inFlight"].as_u64().map(|n| n as usize)) {
                Ok(victim) => json!({ "victim": victim, "skipped": null }),
                Err(why) => json!({ "victim": null, "skipped": why }),
            }
        }
        "thawReason" => json!(swap_freeze::thaw_reason(&from(a))),
        "oneLine" => json!(swap_freeze::one_line(s(&a[0]), a[1].as_u64().unwrap_or(120) as usize)),
        "freezer" => freezer(a),
        "guard" => json!(atc::guard_set(&from::<Vec<atc::PsRow>>(&a["rows"]), &from(&a["roles"])).as_slice()),
        "descendants" => json!(atc::descendant_pids(&from::<Vec<atc::PsRow>>(&a["rows"]), a["pid"].as_i64().unwrap_or(0))),
        "agentCli" => json!(atc::contains_agent_cli(&from::<Vec<atc::PsRow>>(&a["rows"]), &from::<Vec<i64>>(&a["tree"]))),
        "groups" => {
            let mut guard = atc::Pids::default();
            guard.extend(from::<Vec<i64>>(&a["guard"]));
            json!(atc::allowed_groups(&from::<Vec<atc::PsRow>>(&a["rows"]), &from::<Vec<i64>>(&a["tree"]), &guard))
        }
        "outside" => json!(probes::outside_peers_of(&from::<Vec<probes::Peer>>(&a["rows"]), &from(&a["tree"]))),
        "attributable" => {
            let commands: BTreeMap<i64, String> = numbered(&a["commands"]);
            let services: Vec<probes::LaunchctlService> = from(&a["services"]);
            json!(probes::attributable_service_pids(&services, &|pid| commands.get(&pid).cloned(), s(&a["installRoot"])))
        }
        "reporter" => {
            let mut reporter = system_load::LoadTopReporter::new(a["server"].as_i64().unwrap_or(0));
            reporter.threshold = a["threshold"].as_f64().unwrap_or(system_load::LOAD_TOP_THRESHOLD);
            reporter.interval_ms = a["interval"].as_i64().unwrap_or(system_load::LOAD_TOP_INTERVAL_MS);
            let sessions: Vec<(String, i64)> = from(&a["sessions"]);
            let lines: Vec<String> = from::<Vec<Value>>(&a["calls"])
                .iter()
                .filter_map(|c| {
                    let mut ps = || opt(&c["ps"]).map(str::to_string);
                    reporter.report(c["load"].as_f64().unwrap_or(0.0), c["now"].as_i64().unwrap_or(0), &mut ps, &sessions)
                })
                .collect();
            json!(lines)
        }
        "freezerTape" => tape::freezer(a),
        "watchTape" => tape::watch(a),
        "childWeightTape" => tape::child_weight(a),
        "lossesTape" => tape::losses(a),
        "sweepTape" => tape::sweep(a),
        "aliveRuns" => tape::alive_runs(a),
        _ => json!({ "unknown": op }),
    }
}

#[path = "parity_processes/tape.rs"]
mod tape;

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let mut input = String::new();
    if std::io::stdin().read_to_string(&mut input).is_err() {
        std::process::exit(2);
    }
    let cases: Vec<Value> = from(&serde_json::from_str(&input).unwrap_or(Value::Null));
    let mut out = Vec::new();
    for case in &cases {
        out.push(answer(s(&case["op"]), &case["args"]).await);
    }
    println!("{}", Value::Array(out));
}
