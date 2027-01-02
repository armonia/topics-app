//! The ports of the job quota and of the budget governor over the neighbours.

use std::collections::HashMap;
use std::sync::{Arc, Weak};

use topics_server_agents_around::api::{FileLedgerIo, LedgerBatch, LedgerPidRef, LedgerTree, SwapFreezeLedger};
use topics_server_capacity::api::{structural_dispatch_capacity, CapacityMeter};
use topics_server_capacity::ports::{CapacityMachine, CardMemWeight, CheckRun, FleetReading, PortError};
use topics_server_dispatcher::engine::Handle as Dispatcher;
use topics_server_core::rusqlite::Connection;
use topics_server_core::{dirs, js};
use topics_server_fleet::machine::{cpu, host};
use topics_server_fleet::nodes::mem_signal::MemSignal;
use topics_server_native_agent::chat_procs::started_of;
use topics_server_metering::api::{signal_process_tree, Fleet, Signal};
use topics_server_metering::machine::governor::FreezableRun;
use topics_server_metering::machine::heat::HeatRow;
use topics_server_metering::machine::ports::{GovernorHost, ProcessTree, QuotaHost};
use topics_server_shared::services::app_settings::{get_app_settings, resolve_agent_runtime};
use topics_server_system_around::processes::probes::capture_with_deadline;
use topics_server_tasks::ports::StatusPorts;
use topics_server_tasks::AddCommentArgs;
use topics_server_worktrees::api::{worktree_cargo_target, CargoRoots};

use super::heat::{heat_rows, offload_command};
use super::host::{topic_key_matches_sql, worktrees_root};
use super::machine::Descendants;
use crate::wire::system_around::SwapLedger;
use crate::wire::system_around::Freezer;
use crate::wire::tasks::Board;
use crate::App;

/// The two readings the structural size is made of; nothing else of the port is
/// asked by `structural_dispatch_capacity`.
struct Sizing;

impl CapacityMachine for Sizing {
    fn now_ms(&self) -> f64 {
        js::now_ms() as f64
    }

    fn platform(&self) -> &str {
        host::platform()
    }

    fn cores(&self) -> f64 {
        cpu::machine_cores() as f64
    }

    fn total_mem_bytes(&self) -> f64 {
        host::memory_bytes().map_or(0.0, |(total, _)| total)
    }

    fn load1(&self) -> f64 {
        topics_server_system_around::housekeeping::database::load1()
    }

    fn disk_blocks(&self, _path: &str) -> Option<(f64, f64)> {
        None
    }

    fn linux_available_mb(&self) -> Option<f64> {
        None
    }

    fn record_spawn(&self, _kind: &str, _site: &str) {}

    fn fleet(&self) -> Result<Option<FleetReading>, PortError> {
        Ok(None)
    }

    fn session_core_units(&self) -> Result<Vec<f64>, PortError> {
        Ok(Vec::new())
    }

    fn recent_card_peaks_gb(&self) -> Result<Vec<f64>, PortError> {
        Ok(Vec::new())
    }

    fn card_peak_gb(&self, _task_id: &str) -> Option<f64> {
        None
    }

    fn cpu_pct(&self, fallback: Option<f64>) -> Result<Option<f64>, PortError> {
        Ok(fallback)
    }

    fn card_weights(&self) -> Vec<CardMemWeight> {
        Vec::new()
    }

    fn check_runs(&self) -> Vec<CheckRun> {
        Vec::new()
    }

    fn checks_held_for_memory(&self) -> Vec<Option<String>> {
        Vec::new()
    }
}

pub(super) struct Quota {
    pub app: Weak<App>,
}

impl QuotaHost for Quota {
    fn read_task_weight(&self, stored: Option<&str>) -> Option<String> {
        topics_server_tasks::pure::board_base::read_task_weight(stored).map(str::to_string)
    }

    fn concurrency_cap(&self, db: &Connection) -> Option<f64> {
        let board = self.app.upgrade()?.services.find::<Board>()?;
        let cap = board.read_global_cap(db);
        let env = topics_server_shared::api::process_env();
        let cli = resolve_agent_runtime(&get_app_settings(db), &env) == "cli";
        Some(topics_server_tasks::pure::board_contract::sizing_dispatch_cap(
            cap["auto"].as_bool()?,
            cap["max"].as_f64()?,
            Some(structural_dispatch_capacity(&Sizing, cli)),
        ))
    }

    fn topic_session_key_matches_sql(&self, column: &str, topic_id: &str) -> String {
        topic_key_matches_sql(column, topic_id)
    }

    fn topics_home(&self) -> String {
        dirs::topics_home().to_string_lossy().into_owned()
    }

    fn worktree_cargo_env(&self, db: &Connection, session_key: &str) -> Vec<(String, String)> {
        let Some(app) = self.app.upgrade() else { return Vec::new() };
        let roots = CargoRoots {
            shared: cargo_is_shared(get_app_settings(db).cargo_target_mode.as_deref()),
            root: worktrees_root(db, &app.ctx.home),
            default_root: dirs::topics_home().join("worktrees"),
        };
        worktree_cargo_target(db, session_key, &roots)
            .map(|dir| vec![("CARGO_TARGET_DIR".to_string(), dir.to_string_lossy().into_owned())])
            .unwrap_or_default()
    }
}

/// `resolveCargoTargetMode`: only an explicit `per-worktree` leaves cargo alone.
fn cargo_is_shared(written: Option<&str>) -> bool {
    !written.is_some_and(|mode| mode.trim().eq_ignore_ascii_case("per-worktree"))
}

pub(super) struct Governed {
    app: Weak<App>,
}

impl Governed {
    pub(super) fn new(app: &Arc<App>) -> Self {
        Self { app: Arc::downgrade(app) }
    }

    pub(super) fn with_ledger<T>(&self, step: impl FnOnce(&mut SwapFreezeLedger<FileLedgerIo<fn(&str)>>) -> T) -> Result<T, String> {
        let app = self.app.upgrade().ok_or("the server is closing")?;
        let ledger = app.services.find::<SwapLedger>().ok_or("not wired: the swap freeze ledger")?;
        Ok(ledger.with(&app, step))
    }

    /// Continues what was written down for a tree, then forgets it.
    pub(super) fn thaw_recorded(&self, tree_id: &str) -> Result<(), String> {
        self.with_ledger(|ledger| ledger.thaw_tree(tree_id, start_times, continue_pid))
    }

    /// Writes a tree to the freezer's ledger before it is stopped: a boot
    /// continues what is left in it.
    pub(super) fn record_tree(&self, tree_id: String, pid: i32) -> Result<(), String> {
        let mut pids = vec![i64::from(pid)];
        pids.extend(Descendants.descendants(pid).into_iter().map(i64::from));
        // The group too: a member reparented to init is nobody's descendant, and
        // the group is skipped once its leader is gone.
        for member in group_members(i64::from(pid)) {
            if !pids.contains(&member) {
                pids.push(member);
            }
        }
        let starts = start_times(&pids).unwrap_or_default();
        let Some(root_start) = starts.get(&i64::from(pid)).cloned() else { return Err(format!("no identity for pid {pid}")) };
        let batch = LedgerBatch {
            groups: vec![(i64::from(pid), root_start.clone())],
            pids: pids.iter().filter_map(|p| starts.get(p).map(|s| LedgerPidRef { pid: *p, lstart: s.clone() })).collect(),
        };
        self.with_ledger(|ledger| {
            ledger.begin(LedgerTree {
                tree_id: tree_id.clone(),
                session_key: tree_id.clone(),
                frozen_at: js::now_ms() as f64,
                root: LedgerPidRef { pid: i64::from(pid), lstart: root_start },
            });
            ledger.add_batch(&tree_id, &batch)
        })?
    }
}

fn group_members(pgid: i64) -> Vec<i64> {
    let Some(answer) = capture_with_deadline(&["/bin/ps", "-axo", "pid=,pgid="], 4_000, &[("LC_ALL", "C")]) else { return Vec::new() };
    let pair = |line: &str| {
        let mut fields = line.split_whitespace().map(str::parse::<i64>);
        Some((fields.next()?.ok()?, fields.next()?.ok()?))
    };
    answer.text.lines().filter_map(pair).filter(|(_, group)| *group == pgid).map(|(pid, _)| pid).collect()
}

/// SIGCONT to a pid, or to a group when negative.
fn continue_pid(pid: i64) -> Result<(), String> {
    #[cfg(unix)]
    {
        // 0, 1 and -1 would reach a whole group or init.
        let Some(pid) = i32::try_from(pid).ok().filter(|p| p.unsigned_abs() > 1) else { return Err("refused".into()) };
        // SAFETY: a signal to a positive pid or to a group; a dead one is an error.
        if unsafe { libc::kill(pid, libc::SIGCONT) } == 0 {
            return Ok(());
        }
    }
    let _ = pid;
    Err("gone".into())
}

/// Which process each pid is, as the freezer's ledger writes it and a boot compares it.
/// On Linux the mark of the kernel: with the time `ps` tells, a correction of the clock
/// made a stopped command another process, and nobody continued it. Elsewhere the instant in
/// UTC, in the words of `started_of`: in local time a flight did the same.
pub(in crate::wire) fn start_times(pids: &[i64]) -> Option<HashMap<i64, String>> {
    if pids.is_empty() {
        return Some(HashMap::new());
    }
    if cfg!(target_os = "linux") {
        return Some(pids.iter().filter_map(|pid| Some((*pid, started_of(u32::try_from(*pid).ok()?)?))).collect());
    }
    dated_by_ps(pids)
}

fn dated_by_ps(pids: &[i64]) -> Option<HashMap<i64, String>> {
    let list = pids.iter().map(i64::to_string).collect::<Vec<_>>().join(",");
    let answer = capture_with_deadline(&["/bin/ps", "-o", "pid=,lstart=", "-p", &list], 4_000, &[("LC_ALL", "C"), ("TZ", "UTC")])?;
    Some(parse_start_times(&answer.text))
}

fn parse_start_times(text: &str) -> HashMap<i64, String> {
    text.lines()
        .filter_map(|line| {
            let (pid, start) = line.trim().split_once(char::is_whitespace)?;
            Some((pid.parse().ok()?, start.split_whitespace().collect::<Vec<_>>().join("_")))
        })
        .collect()
}

impl GovernorHost for Governed {
    /// Only a budget "by resources" is measured; `None` freezes nothing.
    fn read(&self) -> Option<(f64, f64, Option<f64>)> {
        let app = self.app.upgrade()?;
        let board = app.services.find::<Board>()?;
        let cap = app.ctx.db.read_blocking(|db| Ok(board.read_global_cap(db))).ok()?;
        if cap["mode"] != "resources" {
            return None;
        }
        let load = app.services.find::<Fleet>()?.load()?;
        let fleet = FleetReading {
            core_units: load.core_units,
            scripts_core_units: load.scripts_core_units,
            other_core_units: Some(load.other_core_units),
            other_by_project: Vec::new(),
            mem_gb: load.mem_gb,
            at: Some(load.at),
        };
        let available = app.services.find::<MemSignal>().and_then(|signal| signal.latest_avail_gb());
        let total_mem_gb = host::memory_bytes().map_or(0.0, |(total, _)| total) / 1e9;
        // The running turns do not enter the CPU figures of this reading.
        let read = app.services.find::<CapacityMeter>()?.governor_read(
            &fleet,
            board.budget_share(cap["budgetShare"].as_f64()),
            available,
            cpu::machine_cores() as f64,
            total_mem_gb,
            0.0,
        );
        Some((read.used, read.budget, read.at))
    }

    fn signal_tree(&self, pid: i32, signal: Signal) -> Result<(), String> {
        signal_process_tree(pid, signal, &Descendants);
        Ok(())
    }

    fn log(&self, message: &str) {
        println!("[budget] {message}");
    }

    /// Written behind: the governor may be asked from a thread that must not block.
    fn note(&self, task_id: &str, text: &str) {
        let Some(board) = self.app.upgrade().and_then(|app| app.services.find::<Board>()) else { return };
        let args = AddCommentArgs {
            task_id: task_id.to_string(),
            author: "system".to_string(),
            content: text.to_string(),
            kind: Some("service".to_string()),
            ..Default::default()
        };
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                runtime.spawn_blocking(move || {
                    if let Err(error) = board.write(move |svc| svc.add_comment(&args)) {
                        eprintln!("[budget] note not written: {error}");
                    }
                });
            }
            Err(_) => eprintln!("[budget] note not written: no runtime"),
        }
    }

    fn load_table(&self) -> Option<(Vec<HeatRow>, String)> {
        let table = self.app.upgrade()?.services.find::<Fleet>()?.last_table()?;
        Some((heat_rows(&table), offload_command()))
    }

    fn agent_commands(&self) -> Option<Result<Vec<FreezableRun>, String>> {
        let app = self.app.upgrade()?;
        Some(Ok(app.services.find::<Freezer>()?.agent_commands()))
    }

    fn record(&self, id: &str, pid: i32) -> Result<(), String> {
        self.record_tree(format!("governor:{id}"), pid)
    }

    fn work_frozen(&self, task_id: &str, pid: i32) {
        if let Some(dispatcher) = self.app.upgrade().and_then(|app| app.services.find::<Dispatcher>()) {
            dispatcher.work_frozen(task_id, &format!("cpu:{pid}"));
        }
    }

    fn work_thawed(&self, task_id: &str, pid: i32) {
        if let Some(dispatcher) = self.app.upgrade().and_then(|app| app.services.find::<Dispatcher>()) {
            dispatcher.work_thawed(task_id, &format!("cpu:{pid}"));
        }
    }

    fn release(&self, id: &str) {
        if let Err(error) = self.thaw_recorded(&format!("governor:{id}")) {
            eprintln!("[budget] ledger not released: {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_ps_answer_gives_the_start_of_each_pid() {
        let got = parse_start_times("  12 Mon Jan  5 10:00:00 2026\n\n junk\n7 Tue Jan  6 11:00:00 2026\n");
        assert_eq!(got.len(), 2);
        assert_eq!(got[&12], "Mon_Jan_5_10:00:00_2026");
        assert!(cargo_is_shared(None) && cargo_is_shared(Some("odd")) && !cargo_is_shared(Some(" Per-Worktree ")));
    }

    /// A command stopped in Rome, and a server that starts after a flight: it runs again,
    /// whoever wrote of it. An earlier server wrote a local date with no zone, which proves
    /// nothing against it; what is written now reads the same everywhere. Another process that
    /// holds the pid gets no signal.
    ///
    /// @covers PROC-CLOCK-02
    #[cfg(unix)]
    #[test]
    fn a_command_paused_in_another_time_zone_runs_again_at_boot() {
        use std::os::unix::process::CommandExt;
        use std::process::Command;
        use std::time::Duration;

        let ps = |column: &str, zone: &str, pid: u32| {
            let out = Command::new("ps").args(["-o", column, "-p", &pid.to_string()]).env("LC_ALL", "C").env("TZ", zone).output().unwrap();
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        let base = std::env::temp_dir().join(format!("governor-zone-{}", std::process::id()));
        let mut child = Command::new("sleep").arg("60").process_group(0).spawn().unwrap();
        let (id, pid) = (child.id(), i64::from(child.id()));
        let stopped = || ps("stat=", "UTC", id).starts_with('T');
        let (rome, now) = (ps("lstart=", "Europe/Rome", id), dated_by_ps(&[pid]).unwrap()[&pid].clone());
        let mut wrong = Vec::new();
        for (name, written, wakes) in [("another", format!("{now}0"), false), ("earlier", rome, true), ("now", now, true)] {
            let io = || FileLedgerIo { path: base.join(name).join("freeze.json"), log: |_: &str| {} };
            let it = LedgerPidRef { pid, lstart: written.clone() };
            let mut earlier = SwapFreezeLedger::new(io());
            earlier.begin(LedgerTree { tree_id: "a".into(), session_key: "s".into(), frozen_at: 5.0, root: it.clone() });
            earlier.add_batch("a", &LedgerBatch { groups: vec![(pid, written)], pids: vec![it] }).unwrap();
            assert!(Command::new("kill").args(["-STOP", &pid.to_string()]).status().unwrap().success());
            assert!((0..100).any(|_| stopped() || { std::thread::sleep(Duration::from_millis(20)); false }));
            SwapFreezeLedger::new(io()).thaw_at_boot(dated_by_ps, continue_pid, |_| {}).unwrap();
            std::thread::sleep(Duration::from_millis(300));
            if stopped() == wakes {
                wrong.push(name);
            }
        }
        child.kill().unwrap();
        child.wait().unwrap();
        std::fs::remove_dir_all(&base).unwrap();
        assert!(wrong.is_empty(), "wrong: {wrong:?}");
    }

    /// What the governor writes of a command it stops is what the guard of that command reads:
    /// in other words, a command whose server died would stay stopped.
    ///
    /// @covers PROC-CLOCK-02
    #[cfg(unix)]
    #[test]
    fn the_guard_of_a_paused_command_knows_what_the_governor_wrote() {
        use std::os::unix::process::CommandExt;
        use std::process::Command;
        use std::time::Duration;
        use topics_server_agents_around::terminals::swap_freeze_ledger::start_thaw_guard;

        let state = |pid: u32| String::from_utf8_lossy(&Command::new("ps").args(["-o", "stat=", "-p", &pid.to_string()]).output().unwrap().stdout).trim().to_string();
        let dir = std::env::temp_dir().join(format!("governor-guard-{}", std::process::id()));
        let mut child = Command::new("sleep").arg("60").process_group(0).spawn().unwrap();
        let pid = i64::from(child.id());
        let mark = start_times(&[pid]).unwrap().remove(&pid).expect("a live process has a mark");
        assert_eq!(start_times(&[pid]).unwrap().get(&pid), Some(&mark), "the same at every look");
        assert!(Command::new("kill").args(["-STOP", &pid.to_string()]).status().unwrap().success());
        let runs_within = |tries: usize| (0..tries).any(|_| !state(child.id()).starts_with('T') || { std::thread::sleep(Duration::from_millis(50)); false });
        std::thread::sleep(Duration::from_millis(200));

        start_thaw_guard(&dir, "other", &[LedgerPidRef { pid, lstart: format!("{mark}0") }], std::process::id(), 0).unwrap();
        let taken_for_ours = runs_within(40);
        start_thaw_guard(&dir, "ours", &[LedgerPidRef { pid, lstart: mark }], std::process::id(), 0).unwrap();
        let continued = runs_within(200);
        child.kill().unwrap();
        child.wait().unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(!taken_for_ours, "a process that is not the recorded one was continued");
        assert!(continued, "still stopped: the guard did not know it");
    }
}
