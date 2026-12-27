//! What the heat ladder reads and which levers it pulls
//! (`server/boot/machine-heat-wiring.ts`).

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, PoisonError, Weak};

use serde_json::{json, Value};
use topics_server_agents_around::terminals::swap_freeze_ledger::LedgerPidRef;
use topics_server_core::dirs;
use topics_server_core::js::now_ms;
use topics_server_fleet::machine::host::{cpu_times, load_averages};
use topics_server_fleet::nodes::mem_signal::MemSignal;
use topics_server_metering::machine::fleet::Fleet;
use topics_server_metering::machine::governor::{active_frozen_ids, signal_process_tree, Signal};
use topics_server_metering::machine::heat::jobs::{agent_processes, targets, HeatOwners, HeatRow};
use topics_server_metering::machine::heat::{HeatHost, HeatProcess, HeatSample, HeatSnapshot, PausableJob};
use topics_server_shared::server::atomic_write::write_file_atomic;
use topics_server_shared::server::low_priority::{set_background, set_background_tree};
use topics_server_system_around::processes::probes::capture_with_deadline;
use topics_server_terminals::api::TerminalPort;
use topics_server_terminals::live::Terminals;

use crate::wire::metering::money::{record_frozen_tree, release_frozen_tree, start_times, Descendants};
use crate::wire::system_around::jobs::{Freezer, SwapLedger};
use crate::App;

/// GPU and thermal state need a macOS tool each.
const SLOW_MS: i64 = 30_000;
const KEPT_DURATIONS: usize = 5;
const KEPT_JOBS: usize = 200;

#[derive(Default)]
struct Readings {
    /// Idle and total CPU time of the previous beat.
    cpu: Option<(f64, f64)>,
    slow_at: i64,
    gpu_pct: Option<f64>,
    thermal: Option<f64>,
    /// Shells a person opened, remembered after they close.
    personal: HashSet<String>,
    rows: Vec<HeatRow>,
    processes: Vec<HeatProcess>,
}

pub(super) struct Host {
    app: Weak<App>,
    cores: usize,
    seen: Mutex<Readings>,
}

fn state_file(app: &App, name: &str) -> PathBuf {
    dirs::state_dir(&app.root).join(".state").join(name)
}

fn read_json(app: &App, name: &str) -> Value {
    std::fs::read_to_string(state_file(app, name)).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null)
}

fn hobby_roots(app: &App) -> Vec<String> {
    let listed = read_json(app, "machine-heat.json");
    listed["pauseFirst"].as_array().map_or_else(Vec::new, |list| list.iter().filter_map(|p| p.as_str().map(str::to_string)).collect())
}

/// The output of a tool that answers quickly; `None` when it did not.
fn tool(argv: &[&str]) -> Option<String> {
    capture_with_deadline(argv, 4_000, &[("LC_ALL", "C")]).map(|answer| answer.text)
}

fn gpu_percent(text: &str) -> Option<f64> {
    text.split("\"Device Utilization %\"")
        .skip(1)
        .filter_map(|rest| rest.trim_start().strip_prefix('=')?.trim_start().split(|c: char| !c.is_ascii_digit()).next()?.parse::<f64>().ok())
        .reduce(f64::max)
}

/// Session key and pid of everything Topics knows it owns.
fn session_pids(app: &App) -> Vec<(String, i64)> {
    let cli = topics_server_providers::core::procs::list_session_cli_pids();
    let mut out: Vec<(String, i64)> = cli.into_iter().map(|(key, pid)| (key, i64::from(pid))).collect();
    if let Some(agent) = app.services.find::<topics_server_native_agent::host::NativeAgent>() {
        let commands = agent.commands.0.lock().unwrap_or_else(PoisonError::into_inner);
        out.extend(commands.list().into_iter().map(|c| (c.session_key, i64::from(c.pid))));
    }
    if let Some(terminals) = app.services.find::<Terminals>() {
        out.extend(terminals.owners().iter().filter_map(|t| Some((t["id"].as_str()?.to_string(), t["pid"].as_i64()?))));
    }
    if let Some(fleet) = app.services.find::<Fleet>() {
        out.extend(fleet.detached_pids().into_iter().flat_map(|(key, pids)| pids.into_iter().map(move |pid| (key.clone(), pid))));
    }
    out.retain(|(key, pid)| !key.is_empty() && *pid > 0);
    out
}

/// A terminal opened by no agent and running no agent CLI is the person's own.
fn note_personal_shells(app: &App, personal: &mut HashSet<String>) {
    let Some(terminals) = app.services.find::<Terminals>() else { return };
    let running: HashSet<String> = terminals.agent_cli_pids().iter().filter_map(|p| p["sessionId"].as_str().map(str::to_string)).collect();
    for t in terminals.owners() {
        let Some(id) = t["id"].as_str() else { continue };
        if t["parentSessionKey"].as_str().is_none_or(str::is_empty) && !running.contains(id) {
            personal.insert(id.to_string());
        }
    }
    // Listed before its CLI was known: an agent's after all.
    personal.retain(|id| !running.contains(id));
}

impl Host {
    pub(super) fn new(app: Weak<App>) -> Self {
        Host { app, cores: std::thread::available_parallelism().map_or(1, |n| n.get()), seen: Mutex::default() }
    }

    fn seen(&self) -> MutexGuard<'_, Readings> {
        self.seen.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl HeatHost for Host {
    fn now_ms(&self) -> i64 {
        now_ms()
    }

    fn enabled(&self) -> bool {
        let Some(app) = self.app.upgrade() else { return false };
        // Every beat, switch off included: a shell must be seen while it is still open.
        note_personal_shells(&app, &mut self.seen().personal);
        let read = app.ctx.db.read_blocking(|db| Ok(db.query_row("SELECT heat_control_enabled FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<bool>>(0))?));
        read.ok().flatten().unwrap_or(true)
    }

    fn sample(&self) -> HeatSample {
        let memory_pressure = self.app.upgrade().and_then(|app| app.services.find::<MemSignal>()).is_some_and(|signal| signal.swap().sustained);
        let mut seen = self.seen();
        let times = cpu_times().map(|cores| {
            cores.iter().fold((0.0, 0.0), |(idle, total), c| (idle + c.idle as f64, total + (c.user + c.nice + c.sys + c.idle + c.irq) as f64))
        });
        let cpu_pct = seen
            .cpu
            .zip(times)
            .filter(|(before, after)| after.1 > before.1)
            .map(|(before, after)| ((1.0 - (after.0 - before.0) / (after.1 - before.1)).clamp(0.0, 1.0) * 100.0).round());
        seen.cpu = times;
        if cfg!(target_os = "macos") && now_ms() - seen.slow_at >= SLOW_MS {
            seen.slow_at = now_ms();
            seen.gpu_pct = tool(&["/usr/sbin/ioreg", "-r", "-d", "1", "-w0", "-c", "IOAccelerator"]).and_then(|text| gpu_percent(&text));
            seen.thermal = tool(&["/usr/bin/osascript", "-l", "JavaScript", "-e", "ObjC.import('Foundation'); $.NSProcessInfo.processInfo.thermalState"])
                .and_then(|text| text.trim().parse::<u8>().ok())
                .filter(|state| *state <= 3)
                .map(f64::from);
        }
        let load = load_averages()[0];
        HeatSample { cpu_pct, gpu_pct: seen.gpu_pct, thermal: seen.thermal, load_per_core: (load > 0.0).then(|| load / self.cores.max(1) as f64), memory_pressure }
    }

    fn processes(&self) -> Vec<HeatProcess> {
        let Some(app) = self.app.upgrade() else { return Vec::new() };
        let Some(table) = app.services.find::<Fleet>().and_then(|fleet| fleet.last_table()) else { return Vec::new() };
        let rows: Vec<HeatRow> = table
            .rows
            .iter()
            .map(|r| HeatRow { pid: r.pid, ppid: r.ppid, command: r.command.clone(), cpu_pct: table.instant_cpu.get(&r.pid).copied().unwrap_or(0.0) })
            .collect();
        let sessions = session_pids(&app);
        let projects = app.ctx.db.read_blocking(|db| {
            let mut statement = db.prepare("SELECT path FROM projects WHERE archived = 0")?;
            let paths = statement.query_map([], |r| r.get::<_, String>(0))?;
            Ok(paths.collect::<Result<Vec<_>, _>>()?)
        });
        let mut roots = projects.unwrap_or_default();
        roots.push(dirs::topics_home().join("worktrees").to_string_lossy().into_owned());
        roots.extend(hobby_roots(&app));
        let mut seen = self.seen();
        let owners = HeatOwners { server_pid: i64::from(std::process::id()), sessions: &sessions, roots: &roots, personal: &seen.personal };
        let processes = agent_processes(&rows, &owners);
        seen.rows = rows;
        seen.processes = processes.clone();
        processes
    }

    fn cores(&self) -> f64 {
        self.cores as f64
    }

    /// Linux has no way back from a renice, so only macOS moves processes.
    fn efficiency(&self, pid: i64, on: bool) {
        let Some(app) = self.app.upgrade().filter(|_| cfg!(target_os = "macos")) else { return };
        let Some(ledger) = app.services.find::<SwapLedger>() else { return };
        let written = ledger.with(&app, |l| l.slowed()).into_iter().find(|p| p.pid == pid);
        if !on && written.is_none() {
            return;
        }
        // `ps` said nothing: nothing to undo it by, and the line stays for the next boot.
        let Some(starts) = start_times(&[pid]) else { return };
        let lstart = starts.get(&pid).cloned();
        if on {
            let Some(lstart) = lstart else { return };
            ledger.with(&app, |l| l.slow(&LedgerPidRef { pid, lstart }));
            set_background(pid, true);
            return;
        }
        if written.is_some_and(|p| lstart.as_ref() == Some(&p.lstart)) {
            set_background_tree(pid, false);
        }
        ledger.with(&app, |l| l.unslow(pid));
    }

    fn pausable(&self) -> Vec<PausableJob> {
        let Some(app) = self.app.upgrade() else { return Vec::new() };
        let Some(freezer) = app.services.find::<Freezer>() else { return Vec::new() };
        let frozen = active_frozen_ids();
        let commands = freezer.agent_commands().into_iter().filter(|r| !frozen.contains(&r.id)).collect();
        let detached: Vec<i64> = app.services.find::<Fleet>().map_or_else(Vec::new, |f| f.detached_pids().into_values().flatten().collect());
        let (rows, processes) = {
            let seen = self.seen();
            (seen.rows.clone(), seen.processes.clone())
        };
        targets(&rows, &processes, commands, &detached, &hobby_roots(&app), &|pid| freezer.stoppable(pid))
    }

    fn pause(&self, job: &PausableJob) -> bool {
        let Some(app) = self.app.upgrade() else { return false };
        if let Err(error) = record_frozen_tree(&app, &format!("heat:{}", job.run.id), job.run.pid) {
            eprintln!("[heat] not paused: {error}");
            return false;
        }
        signal_process_tree(job.run.pid, Signal::Stop, &Descendants);
        if let Some(hook) = &job.run.on_freeze {
            hook();
        }
        true
    }

    fn resume(&self, job: &PausableJob) {
        signal_process_tree(job.run.pid, Signal::Continue, &Descendants);
        if let Some(app) = self.app.upgrade() {
            release_frozen_tree(&app, &format!("heat:{}", job.run.id));
        }
        if let Some(hook) = &job.run.on_thaw {
            hook();
        }
    }

    fn durations(&self, key: &str) -> Vec<i64> {
        let Some(app) = self.app.upgrade() else { return Vec::new() };
        let all = read_json(&app, "heat-history.json");
        all[key].as_array().map_or_else(Vec::new, |list| list.iter().filter_map(Value::as_i64).collect())
    }

    fn record_duration(&self, key: &str, ms: i64) {
        let Some(app) = self.app.upgrade() else { return };
        let mut all = read_json(&app, "heat-history.json").as_object().cloned().unwrap_or_default();
        let mut list = all.shift_remove(key).and_then(|v| v.as_array().cloned()).unwrap_or_default();
        list.push(json!(ms));
        list.drain(..list.len().saturating_sub(KEPT_DURATIONS));
        // Re-inserted last, so the cap drops the jobs not seen for longest.
        all.insert(key.to_string(), Value::Array(list));
        while all.len() > KEPT_JOBS {
            let Some(oldest) = all.keys().next().cloned() else { break };
            all.shift_remove(&oldest);
        }
        if let Err(error) = write_file_atomic(&state_file(&app, "heat-history.json"), Value::Object(all).to_string().as_bytes(), None) {
            eprintln!("[heat] history not written: {error}");
        }
    }

    fn changed(&self, snapshot: &HeatSnapshot) {
        let Some(app) = self.app.upgrade() else { return };
        let mut frame = json!(snapshot);
        frame["type"] = json!("heat:state");
        app.ctx.events.publish(frame);
    }

    fn log(&self, line: &str) {
        println!("[heat] {line}");
    }
}
