//! `server/boot/machine-heat-wiring.ts` and `server/routes/machine-heat.ts`:
//! where the heat ladder of `server-metering` reads and what it pulls in the
//! running server, its routes, and what the neighbours ask it.
//!
//! Off with `TOPICS_HEAT=0`, in a quiet copy (it would slow the real server's
//! processes), and on an e2e server, whose runner's load is not what the server
//! is about. Hobby projects (paused first, and the only ones whose detached jobs
//! are paused too) are listed by folder in `<state>/machine-heat.json`:
//! `{ "pauseFirst": ["/path/to/project"] }`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError, Weak};
use std::time::Duration;

use axum::body::Bytes;
use axum::http::HeaderMap;
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Map, Value};
use topics_server_agents_around::api::LedgerPidRef;
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::{dirs, Ctx, Reply};
use topics_server_fleet::machine::cpu::{busy_pct_between, machine_cores, sum_ticks, CpuTicks};
use topics_server_fleet::machine::host::{cpu_times, load_average};
use topics_server_fleet::nodes::mem_signal::MemSignal;
use topics_server_metering::api::{signal_process_tree, BudgetGovernor, Fleet, Signal};
use topics_server_metering::machine::heat::{
    agent_processes, heat_signal_it, heat_targets, parse_gpu_percent, parse_thermal_state, weighs_most, Choice, GoneCpu, HeatHost, Heaviest, HeatOwners, HeatProcess, HeatRow,
    HeatSample, HeatSnapshot, MachineHeat, PausableJob, PersonalShells, ShellProcesses, TargetsInput,
};
use topics_server_metering::machine::fleet::{responsible_pid, FleetTable};
use topics_server_metering::machine::ports::GovernorHost;
use topics_server_native_agent::host::NativeAgent;
use topics_server_shared::server::atomic_write::write_file_atomic;
use topics_server_shared::server::low_priority::{set_background, set_background_tree};
use topics_server_shared::server::shutdown_hooks::ShutdownHooks;
use topics_server_shared::server::turn_ceiling::{machine_noun, HeatReading};
use topics_server_shared::services::app_settings::{get_app_settings, resolve_owner_names};
use topics_server_system_around::processes::offload_guard::parse_offload_guard_config;
use topics_server_system_around::processes::probes::capture_with_deadline;
use topics_server_terminals::api::TerminalPort;
use topics_server_terminals::live::Terminals;

use super::governor::{start_times, Governed};
use super::machine::Descendants;
use super::{e2e, quiet_skip};
use crate::wire::chat_around::person::Person;
use crate::wire::system_around::Freezer;
use crate::App;

/// The governor's beat.
const BEAT: Duration = Duration::from_secs(10);
/// The two macOS tools are asked at most this often.
const SLOW_MS: i64 = 30_000;
const KEPT_DURATIONS: usize = 5;
const KEPT_JOBS: usize = 200;

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

/// `createHeatSensors`: a tool that does not answer is `None`, never zero.
#[derive(Default)]
struct Sensors {
    base: Option<CpuTicks>,
    slow_at: i64,
    gpu_pct: Option<f64>,
    thermal: Option<f64>,
}

impl Sensors {
    fn read(&mut self, memory_pressure: bool) -> HeatSample {
        let ticks = cpu_times().as_deref().and_then(sum_ticks);
        let cpu_pct = busy_pct_between(self.base, ticks);
        self.base = ticks;
        if cfg!(target_os = "macos") && now_ms() - self.slow_at >= SLOW_MS {
            self.slow_at = now_ms();
            let tool = |argv: &[&str]| capture_with_deadline(argv, 4_000, &[("LC_ALL", "C")]).map(|c| c.text);
            let state = "ObjC.import('Foundation'); $.NSProcessInfo.processInfo.thermalState";
            self.gpu_pct = tool(&["/usr/sbin/ioreg", "-r", "-d", "1", "-w0", "-c", "IOAccelerator"]).and_then(|t| parse_gpu_percent(&t));
            self.thermal = tool(&["/usr/bin/osascript", "-l", "JavaScript", "-e", state]).and_then(|t| parse_thermal_state(&t));
        }
        let load_per_core = load_average().filter(|load| *load > 0.0).map(|load| load / machine_cores() as f64);
        HeatSample { cpu_pct, gpu_pct: self.gpu_pct, thermal: self.thermal, load_per_core, memory_pressure }
    }
}

/// The person's own shells and what was left running in them, remembered for as
/// long as the server runs: the ladder never touches them and the round for
/// stopped orphans never closes them.
#[derive(Default)]
struct Shells(Mutex<PersonalShells>);

/// The shells seen so far, and the processes of theirs still alive.
#[derive(Default)]
pub(in crate::wire) struct Theirs {
    pub sessions: HashSet<String>,
    pub jobs: HashSet<i64>,
}

/// Looks at the terminals open now.
pub(in crate::wire) fn see_personal_shells(app: &App) -> Theirs {
    let Some(shells) = app.services.find::<Shells>() else { return Theirs::default() };
    let fleet = app.services.find::<Fleet>();
    let rows = fleet.as_ref().and_then(|fleet| fleet.last_table()).map(|table| heat_rows(&table)).unwrap_or_default();
    let detached: Vec<(String, Vec<i64>)> = fleet.map(|fleet| fleet.detached_pids()).unwrap_or_default().into_iter().collect();
    let (mut open, mut heads, mut agents, mut agent_pids) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    if let Some(terminals) = app.services.find::<Terminals>() {
        let port: &dyn TerminalPort = &*terminals;
        let id = |v: &Value, name: &str| v[name].as_str().filter(|s| !s.is_empty()).map(str::to_string);
        for t in port.owners().iter() {
            let Some(name) = id(t, "id") else { continue };
            heads.extend(t["pid"].as_i64().map(|pid| (name.clone(), pid)));
            open.push((name, id(t, "parentSessionKey").is_some()));
        }
        for cli in terminals.agent_cli_pids().iter() {
            agents.extend(id(cli, "sessionId"));
            agent_pids.extend(cli["pid"].as_i64());
        }
    }
    let mut shells = lock(&shells.0);
    let sessions = shells.see(&open, &agents).clone();
    let jobs = shells.jobs(&ShellProcesses { rows: &rows, terminals: &heads, agent_pids: &agent_pids, detached: &detached });
    Theirs { sessions, jobs }
}

struct Host {
    app: Weak<App>,
    levers: Governed,
    state_dir: PathBuf,
    sensors: Mutex<Sensors>,
    /// The last table read, the agents' processes in it and what is in no row of it.
    table: Mutex<(Vec<HeatRow>, Vec<HeatProcess>, GoneCpu)>,
}

impl Host {
    fn new(app: &Arc<App>) -> Self {
        Host {
            app: Arc::downgrade(app),
            levers: Governed::new(app),
            state_dir: dirs::state_dir(&app.root),
            sensors: Mutex::default(),
            table: Mutex::default(),
        }
    }

    fn hobbies(&self) -> Vec<String> {
        let listed = read_json(&self.state_dir.join("machine-heat.json"));
        let folders = listed.as_ref().and_then(|v| v["pauseFirst"].as_array()).into_iter().flatten();
        folders.filter_map(|p| p.as_str().map(str::to_string)).collect()
    }

    fn roots(&self, app: &App) -> Vec<String> {
        let projects = app.ctx.db.read_blocking(|db| {
            let mut statement = db.prepare("SELECT path FROM projects WHERE archived = 0")?;
            let rows = statement.query_map([], |r| r.get::<_, String>(0))?;
            rows.collect::<Result<Vec<_>, _>>()
        });
        let mut roots = projects.unwrap_or_default();
        roots.push(app.ctx.home.join(".topics").join("worktrees").to_string_lossy().into_owned());
        roots.extend(self.hobbies());
        roots
    }

    /// Every session and the pids Topics knows it owns.
    fn session_pids(app: &App) -> Vec<(String, Vec<i64>)> {
        let mut found: Vec<(String, i64)> =
            topics_server_providers::core::procs::list_session_cli_pids().into_iter().map(|(key, pid)| (key, i64::from(pid))).collect();
        if let Some(agent) = app.services.find::<NativeAgent>() {
            found.extend(lock(&agent.commands.0).list().into_iter().map(|c| (c.session_key, c.pid)));
        }
        if let Some(terminals) = app.services.find::<Terminals>() {
            let port: &dyn TerminalPort = &*terminals;
            found.extend(port.owners().iter().filter_map(|t| Some((t["id"].as_str()?.to_string(), t["pid"].as_i64()?))));
        }
        let detached = app.services.find::<Fleet>().map(|fleet| fleet.detached_pids()).unwrap_or_default();
        found.extend(detached.into_iter().flat_map(|(key, pids)| pids.into_iter().map(move |pid| (key.clone(), pid))));
        found.into_iter().filter(|(key, pid)| !key.is_empty() && *pid > 0).map(|(key, pid)| (key, vec![pid])).collect()
    }

    /// `heat-priority.ts`: written down before the process is slowed, so a restart
    /// can undo it. Undone unless the pid is another's by now, and on its whole tree: what it
    /// started while slowed was born slow and stays so by itself.
    fn move_process(&self, pid: i64, on: bool, starts: &dyn Fn(i64) -> Option<Option<String>>, act: &mut dyn FnMut(i64, bool)) {
        if on {
            // No identity, nothing to undo it by after a restart: left where it is.
            let Some(Some(lstart)) = starts(pid) else { return };
            if self.levers.with_ledger(|ledger| ledger.slow(&LedgerPidRef { pid, lstart })).is_ok() {
                act(pid, true);
            }
            return;
        }
        let written = self.levers.with_ledger(|ledger| ledger.slowed()).unwrap_or_default().into_iter().find(|p| p.pid == pid);
        let Some(written) = written else { return };
        // `ps` said nothing: the line stays, for the next boot to try.
        let Some(now) = starts(pid) else { return };
        // Missing from the answer is not another's: `ps` that fails says the same, and the line goes now.
        if now.is_none_or(|now| now == written.lstart) {
            act(pid, false);
        }
        let _ = self.levers.with_ledger(|ledger| ledger.unslow(pid));
    }

    fn history(&self) -> PathBuf {
        self.state_dir.join("heat-history.json")
    }
}

/// The fleet's table as the brakes weigh it: each process with its CPU since the previous reading.
pub(super) fn heat_rows(table: &FleetTable) -> Vec<HeatRow> {
    let cpu = |pid: i64| table.instant_cpu.get(&pid).copied().unwrap_or(0.0);
    table.rows.iter().map(|r| HeatRow { pid: r.pid, ppid: r.ppid, pgid: group_of(r.pid), command: r.command.clone(), cpu_pct: cpu(r.pid) }).collect()
}

/// The pages an app shows run in processes of the system's own web engine: their
/// weight is the app's, and macOS knows which app answers for them.
fn name_web_pages(rows: &mut [HeatRow]) {
    let page = |row: &HeatRow| row.command.contains("/com.apple.WebKit.");
    let owners: HashMap<i64, i64> = rows.iter().filter(|row| page(row)).filter_map(|row| Some((row.pid, responsible_pid(row.pid)?))).collect();
    let apps: HashMap<i64, String> = rows.iter().filter(|row| owners.values().any(|pid| *pid == row.pid)).map(|row| (row.pid, row.command.clone())).collect();
    for row in rows {
        if let Some(app) = owners.get(&row.pid).and_then(|pid| apps.get(pid)) {
            row.command.clone_from(app);
        }
    }
}

/// The process group of a live pid, 0 when there is none to tell: the fleet's
/// table has no column for it.
fn group_of(pid: i64) -> i64 {
    #[cfg(unix)]
    // SAFETY: reads one kernel field; 0 would ask for the caller's own group.
    if let Some(pid) = i32::try_from(pid).ok().filter(|pid| *pid > 0) {
        return i64::from(unsafe { libc::getpgid(pid) }.max(0));
    }
    let _ = pid;
    0
}

/// The command this user routes work elsewhere with; empty when none is set.
pub(super) fn offload_command() -> String {
    let raw = read_json(&dirs::topics_home().join("offload-guard.json"));
    raw.map(|raw| parse_offload_guard_config(&raw).offload_command).unwrap_or_default()
}

/// `ps -o lstart=` of one pid: `None` when `ps` did not answer, `Some(None)` when it is gone.
fn start_of(pid: i64) -> Option<Option<String>> {
    start_times(&[pid]).map(|mut starts| starts.remove(&pid))
}

impl HeatHost for Host {
    fn now_ms(&self) -> i64 {
        now_ms()
    }

    fn cores(&self) -> f64 {
        machine_cores() as f64
    }

    fn machine(&self) -> &'static str {
        machine_noun()
    }

    fn sample(&self) -> HeatSample {
        let signal = self.app.upgrade().and_then(|app| app.services.find::<MemSignal>());
        lock(&self.sensors).read(signal.is_some_and(|signal| signal.swap().sustained))
    }

    fn processes(&self) -> Vec<HeatProcess> {
        let Some(app) = self.app.upgrade() else { return Vec::new() };
        let Some(table) = app.services.find::<Fleet>().and_then(|fleet| fleet.last_table()) else { return Vec::new() };
        let rows = heat_rows(&table);
        let theirs = see_personal_shells(&app);
        let owners = HeatOwners {
            server_pid: i64::from(std::process::id()),
            sessions: Self::session_pids(&app),
            roots: self.roots(&app),
            personal: theirs.sessions,
            personal_jobs: theirs.jobs,
        };
        let processes = agent_processes(&rows, &owners);
        *lock(&self.table) = (rows, processes.clone(), table.gone);
        processes
    }

    /// Linux has no way back from a renice, so only macOS moves processes.
    fn efficiency(&self, pid: i64, on: bool) {
        if cfg!(target_os = "macos") {
            self.move_process(pid, on, &start_of, &mut |pid, on| {
                if on {
                    set_background(pid, true);
                } else {
                    set_background_tree(pid, false);
                }
            });
        }
    }

    /// Still alive under another owner: it gets its speed back. Gone: only its line goes.
    fn forget(&self, pid: i64) {
        self.efficiency(pid, false);
    }

    /// Unset is on. Every beat, switch off included, looks at the shells: one
    /// must be seen while it is still open.
    fn enabled(&self) -> bool {
        let Some(app) = self.app.upgrade() else { return false };
        see_personal_shells(&app);
        let set = app.ctx.db.read_blocking(|db| db.query_row("SELECT heat_control_enabled FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<i64>>(0)));
        set.ok().flatten().is_none_or(|on| on == 1)
    }

    fn heaviest(&self) -> Option<Heaviest> {
        let (mut rows, processes, gone) = lock(&self.table).clone();
        name_web_pages(&mut rows);
        weighs_most(&rows, &processes, i64::from(std::process::id()), gone)
    }

    fn turns_waiting(&self) -> usize {
        self.app.upgrade().map_or(0, |app| queued_turns(&app).len())
    }

    /// Commands of the agents, plus what a hobby project left detached.
    fn pausable(&self) -> Vec<PausableJob> {
        let Some(app) = self.app.upgrade() else { return Vec::new() };
        let Some(freezer) = app.services.find::<Freezer>() else { return Vec::new() };
        let frozen = app.services.find::<BudgetGovernor>().map(|governor| governor.frozen_ids()).unwrap_or_default();
        let commands = freezer.agent_commands().into_iter().filter(|run| !frozen.contains(&run.id)).collect();
        let detached = app.services.find::<Fleet>().map(|fleet| fleet.detached_pids()).unwrap_or_default().into_values().collect();
        let (rows, processes, _) = lock(&self.table).clone();
        let launcher = offload_command();
        let input = TargetsInput { rows: &rows, processes: &processes, commands, detached, hobbies: &self.hobbies(), launcher: &launcher };
        heat_targets(input, &mut |pid| freezer.stoppable(pid))
    }

    fn pause(&self, job: &PausableJob) -> Result<(), String> {
        let run = &job.run;
        self.levers.record_tree(format!("heat:{}", run.id), run.pid)?;
        signal_process_tree(run.pid, Signal::Stop, &Descendants);
        if let Some(hook) = &run.on_freeze {
            hook();
        }
        if let Some(task) = &run.task_id {
            self.levers.work_frozen(task, run.pid);
        }
        Ok(())
    }

    fn resume(&self, job: &PausableJob) -> Result<(), String> {
        let run = &job.run;
        signal_process_tree(run.pid, Signal::Continue, &Descendants);
        let released = self.levers.thaw_recorded(&format!("heat:{}", run.id));
        if let Some(hook) = &run.on_thaw {
            hook(topics_server_shared::server::freeze_cause::FreezeCause::Heat);
        }
        if let Some(task) = &run.task_id {
            self.levers.work_thawed(task, run.pid);
        }
        released
    }

    fn durations(&self, key: &str) -> Vec<i64> {
        let all = read_json(&self.history());
        let list = all.as_ref().and_then(|v| v[key].as_array()).into_iter().flatten();
        list.filter_map(|ms| ms.as_f64().map(|ms| ms as i64)).collect()
    }

    /// The last runs of each job, in one file: the server restarts often.
    fn record_duration(&self, key: &str, ms: i64) {
        let mut all = match read_json(&self.history()) {
            Some(Value::Object(all)) => all,
            _ => Map::new(),
        };
        let mut list = all.shift_remove(key).and_then(|v| v.as_array().cloned()).unwrap_or_default();
        list.push(ms.into());
        list.drain(..list.len().saturating_sub(KEPT_DURATIONS));
        // Inserted last, so the cap drops the jobs not seen for longest.
        all.insert(key.to_string(), list.into());
        let over = all.len().saturating_sub(KEPT_JOBS);
        let kept: Map<String, Value> = all.into_iter().skip(over).collect();
        if let Err(error) = write_file_atomic(&self.history(), Value::Object(kept).to_string().as_bytes(), None) {
            eprintln!("[heat] history not written: {error}");
        }
    }

    fn changed(&self, snapshot: &HeatSnapshot) {
        if let Some(app) = self.app.upgrade() {
            app.ctx.events.publish(frame(snapshot));
        }
    }

    fn log(&self, line: &str) {
        println!("[heat] {line}");
    }
}

fn frame(snapshot: &HeatSnapshot) -> Value {
    let mut frame = Map::from_iter([("type".to_string(), json!("heat:state"))]);
    if let Value::Object(fields) = snapshot.to_json() {
        frame.extend(fields);
    }
    Value::Object(frame)
}

/// The turns in line for the computer, none without a ceiling.
fn queued_turns(app: &App) -> Vec<String> {
    crate::wire::turn_ceiling::door(app).and_then(|d| d.ceiling().cloned()).map(|c| c.queued()).unwrap_or_default()
}

// ---- what the neighbours ask ----

/// `None` when the ladder is off: nothing is slowed.
pub(in crate::wire) fn service(app: &App) -> Option<Arc<MachineHeat>> {
    app.services.find::<MachineHeat>()
}

pub(in crate::wire) fn level(app: &App) -> u8 {
    service(app).map_or(0, |heat| heat.level())
}

/// What a turn that starts by itself reads of the machine, from the last beat.
pub(in crate::wire) fn reading(app: &App) -> HeatReading {
    let Some(heat) = service(app) else { return HeatReading::default() };
    let seen = heat.reading().unwrap_or_default();
    let at_limit = if seen.memory_pressure {
        Some("the computer is out of memory".to_string())
    } else {
        seen.thermal.is_some_and(|state| state >= 2.0).then(|| "the computer is too hot".to_string())
    };
    HeatReading { cpu_pct: seen.cpu_pct, busy: heat.level() >= 3, at_limit }
}

/// For a window that has just connected. Calm says nothing.
pub(in crate::wire) fn open_frame(app: &App) -> Option<Value> {
    service(app).map(|heat| heat.snapshot()).filter(|s| s.level > 0).map(|s| frame(&s))
}

/// `loadWaitOf`: why a sub-agent is not moving, for the parent that lists it.
/// One held for load looked like one that had stopped, and was started again.
pub(in crate::wire) fn load_wait(app: &App, session_key: &str) -> Option<String> {
    let ceiling = crate::wire::turn_ceiling::door(app).and_then(|d| d.ceiling().cloned());
    let queued = ceiling.is_some_and(|c| c.is_queued(session_key));
    load_wait_words(service(app).map(|heat| heat.snapshot()), queued, session_key)
}

fn load_wait_words(heat: Option<HeatSnapshot>, queued: bool, session_key: &str) -> Option<String> {
    let paused = heat.as_ref().is_some_and(|h| h.paused.iter().any(|p| p.session_key.as_deref() == Some(session_key)));
    if !paused && !queued {
        return None;
    }
    let what = if paused { "its command is paused" } else { "waiting its turn" };
    let why = if heat.as_ref().is_some_and(|h| h.level > 0) { "the computer is too hot" } else { "the computer is full" };
    let when = heat.and_then(|h| h.resume_at).map(|at| format!(", expected around {}", iso_time(at))).unwrap_or_default();
    Some(format!("{what} because {why}{when}; it resumes by itself, do not stop or restart it"))
}

// ---- the routes ----

async fn read(app: Arc<App>, ctx: Ctx) -> Response {
    let owner = ctx.db.read(|db| Ok(resolve_owner_names(&get_app_settings(db)).into_iter().next())).await.ok().flatten();
    let snapshot = service(&app).map_or_else(|| HeatSnapshot::calm(machine_noun()), |heat| heat.snapshot());
    // The list of the queued turns takes the place of the snapshot's count.
    let waiting = queued_turns(&app);
    let mut body = snapshot.to_json();
    body["waiting"] = waiting.into();
    // The line of the top-bar menu, which has no catalogue of its own.
    body["signal"] = (snapshot.level > 0).then(|| heat_signal_it(&snapshot, now_ms())).into();
    body["ownerName"] = owner.into();
    Reply::json(body)
}

/// A person's control: an agent that could lift its own wait would make the
/// ladder useless.
fn refused(app: &Arc<App>, ctx: &Ctx, headers: &HeaderMap, what: &str) -> Option<Response> {
    let person = tokio::task::block_in_place(|| Person::new(app, ctx).by_interface(headers));
    (!person).then(|| Reply::json_status(403, Person::only_body(what)))
}

/// `req.json().catch(() => null)`.
fn field(body: &Bytes, name: &str) -> Option<String> {
    serde_json::from_slice::<Value>(body).ok()?[name].as_str().map(str::to_string)
}

/// The ladder blocks: it signals processes and waits for a beat in flight.
async fn asked(app: &App, ask: impl FnOnce(&MachineHeat) -> bool + Send + 'static) -> bool {
    let Some(heat) = service(app) else { return false };
    tokio::task::spawn_blocking(move || ask(&heat)).await.unwrap_or(false)
}

async fn choose(app: Arc<App>, ctx: Ctx, headers: HeaderMap, body: Bytes) -> Response {
    if let Some(refusal) = refused(&app, &ctx, &headers, "choosing what to pause for load") {
        return refusal;
    }
    let choice = match field(&body, "choice").as_deref() {
        Some("pause") => Choice::Pause,
        Some("leave") => Choice::Leave,
        _ => return Reply::json_status(400, json!({ "error": "choice must be pause or leave" })),
    };
    Reply::json(json!({ "ok": asked(&app, move |heat| heat.choose(choice)).await }))
}

async fn resume(app: Arc<App>, ctx: Ctx, headers: HeaderMap, body: Bytes) -> Response {
    if let Some(refusal) = refused(&app, &ctx, &headers, "resuming work held for load") {
        return refusal;
    }
    let ceiling = crate::wire::turn_ceiling::door(&app).and_then(|d| d.ceiling().cloned());
    // `{ all: true }`: everything that is held.
    if serde_json::from_slice::<Value>(&body).is_ok_and(|v| v["all"] == true) {
        if let Some(ceiling) = ceiling {
            for session in ceiling.queued() {
                ceiling.release(&session);
            }
        }
        asked(&app, |heat| {
            heat.resume_all();
            true
        })
        .await;
        return Reply::json(json!({ "ok": true }));
    }
    let Some(session) = field(&body, "sessionKey").filter(|key| !key.is_empty()) else {
        return Reply::json_status(400, json!({ "error": "sessionKey required" }));
    };
    if let Some(ceiling) = ceiling {
        ceiling.release(&session);
    }
    asked(&app, move |heat| {
        heat.resume_session(&session);
        true
    })
    .await;
    Reply::json(json!({ "ok": true }))
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let (reads, chooses, resumes) = (app.clone(), app.clone(), app.clone());
    Router::new()
        .route("/api/machine/heat", get(move |ctx: Ctx| read(reads, ctx)))
        .route("/api/machine/heat/choice", post(move |ctx: Ctx, headers: HeaderMap, body: Bytes| choose(chooses, ctx, headers, body)))
        .route("/api/machine/heat/resume", post(move |ctx: Ctx, headers: HeaderMap, body: Bytes| resume(resumes, ctx, headers, body)))
}

pub(super) fn install(app: &Arc<App>) {
    // Kept with the ladder off too: the orphan round asks for them.
    app.services.put(Arc::new(Shells::default()));
    if std::env::var("TOPICS_HEAT").is_ok_and(|v| v.trim() == "0") || e2e() || quiet_skip("machine heat") {
        return;
    }
    app.services.put(Arc::new(MachineHeat::new(Arc::new(Host::new(app)))));
}

pub(super) fn start(app: &Arc<App>) {
    let Some(heat) = service(app) else { return };
    // What the ladder paused or slowed comes back with the server that did it.
    if let Some(hooks) = app.services.find::<ShutdownHooks>() {
        let heat = heat.clone();
        hooks.register("machine heat", move || async move {
            let _ = tokio::task::spawn_blocking(move || heat.restore()).await;
        });
    }
    let fleet = app.services.get::<Fleet>();
    tokio::spawn(async move {
        let mut beat = tokio::time::interval(BEAT);
        beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        beat.tick().await;
        loop {
            tokio::select! {
                _ = beat.tick() => {}
                () = super::machine::somebody_waited_enough(heat.release_in()) => {
                    let heat = heat.clone();
                    if let Err(error) = tokio::task::spawn_blocking(move || heat.release_due()).await {
                        eprintln!("[heat] release failed: {error}");
                    }
                    continue;
                }
            }
            let (heat, fleet) = (heat.clone(), fleet.clone());
            let round = tokio::task::spawn_blocking(move || {
                // A fresh table, or the one another beat has just read.
                fleet.usage();
                heat.tick();
            });
            if let Err(error) = round.await {
                eprintln!("[heat] tick failed: {error}");
            }
        }
    });
}

#[cfg(all(test, unix))]
#[path = "heat_tests.rs"]
mod tests;
