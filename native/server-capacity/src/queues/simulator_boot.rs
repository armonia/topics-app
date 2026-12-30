//! A simulator booted by an agent, followed from the process table (port of
//! `server/services/simulator-boot.ts`).
//!
//! `simctl boot` returns at once and the simulator keeps booting with hundreds of
//! processes, all below `launchd_sim`, a child of launchd: neither the command's
//! tree nor its process group reaches them. The watch waits for the
//! `launchd_sim` of the device the command names, moves it and everything below
//! it to background priority, and keeps the place of the heavy line taken until
//! the boot has settled. A simulator older than the watch, or of a device the
//! command does not name, is never touched.

use std::collections::HashSet;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use regex::Regex;

use crate::queues::heavy_command::simulator_boot_target;
pub use crate::queues::simulator_mac::{machine_simulator_watch, parse_etime, parse_simulator_rows, MacSimulators};

const TICK: Duration = Duration::from_secs(1);
/// A booted simulator is swept at this pace, for the processes it starts later.
const SETTLED_EVERY_TICKS: u64 = 10;
/// Below this CPU (percent of one core, whole tree) for two looks, the boot is over.
const SETTLED_CPU_PCT: f64 = 100.0;
const MAX_BOOT_MS: i64 = 5 * 60_000;
/// A boot command that ended without a simulator showing up failed.
const NO_SHOW_AFTER_END_MS: i64 = 10_000;
const NO_SHOW_MS: i64 = 3 * 60_000;

static LAUNCHD_SIM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"launchd_sim\b.*/CoreSimulator/Devices/([0-9A-Fa-f-]{36})/").expect("launchd_sim pattern"));
static UDID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9A-Fa-f-]{36}$").expect("udid pattern"));

#[derive(Debug, Clone, PartialEq)]
pub struct SimulatorRow {
    pub pid: i64,
    pub ppid: i64,
    pub cpu_pct: f64,
    /// Seconds since the process started.
    pub age_sec: i64,
    pub command: String,
}

/// What the watch reads and does on the machine.
pub trait SimulatorSystem: Send + Sync + 'static {
    fn now_ms(&self) -> i64;
    /// The process table, or `None` when it could not be read.
    fn rows(&self) -> Option<Vec<SimulatorRow>>;
    /// The device ids that carry this name.
    fn udids_named(&self, name: &str) -> Vec<String>;
    fn background(&self, pid: i64);
}

struct Watch {
    id: String,
    target: String,
    started_at: i64,
    ended_at: Option<i64>,
    /// The command runs without a place: it may never run at all.
    placeless: bool,
    udids: HashSet<String>,
    /// The `launchd_sim` claimed, and when.
    sim: Option<(i64, i64)>,
    lowered: HashSet<i64>,
    calm: u32,
    settled: bool,
}

impl Watch {
    fn over(&self, now: i64) -> bool {
        self.sim.is_none() && (now - self.started_at > NO_SHOW_MS || self.ended_at.is_some_and(|at| now - at > NO_SHOW_AFTER_END_MS))
    }
}

#[derive(Default)]
struct State {
    watches: Vec<Watch>,
    ticks: u64,
    ticking: bool,
}

pub struct SimulatorBootWatch<S> {
    pub system: S,
    state: Mutex<State>,
}

impl<S: SimulatorSystem> SimulatorBootWatch<S> {
    pub fn new(system: S) -> Self {
        Self { system, state: Mutex::default() }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn is_boot(&self, label: &str) -> bool {
        simulator_boot_target(label).is_some()
    }

    /// `placeless`: the command runs without a place, after waiting too long or being stopped.
    pub fn start(&self, id: &str, label: &str, placeless: bool) {
        let Some(target) = simulator_boot_target(label) else { return };
        let started_at = self.system.now_ms();
        let watch = Watch { id: id.to_string(), target, started_at, ended_at: None, placeless, udids: HashSet::new(), sim: None, lowered: HashSet::new(), calm: 0, settled: false };
        let mut state = self.state();
        state.watches.retain(|w| w.id != id);
        state.watches.push(watch);
    }

    /// The command that asked is over.
    pub fn ended(&self, id: &str) {
        let now = self.system.now_ms();
        if let Some(w) = self.state().watches.iter_mut().find(|w| w.id == id) {
            w.ended_at.get_or_insert(now);
        }
    }

    pub fn booting(&self, id: &str) -> bool {
        // One given up on is gone: `tick` drops it, after a look that could have seen its simulator.
        self.state().watches.iter().any(|w| w.id == id && !w.settled)
    }

    /// Starts the looking thread when there is something to watch and none runs.
    pub fn run(self: &Arc<Self>) {
        {
            let mut state = self.state();
            if state.ticking || state.watches.is_empty() {
                return;
            }
            state.ticking = true;
        }
        let watch = Arc::clone(self);
        std::thread::spawn(move || loop {
            std::thread::sleep(TICK);
            watch.tick();
            let mut state = watch.state();
            if state.watches.is_empty() {
                state.ticking = false;
                return;
            }
        });
    }

    /// One look. The process table and the device names are read outside the
    /// lock: the broker asks `booting` while it holds its own.
    pub fn tick(&self) {
        let (due, names) = {
            let mut state = self.state();
            state.ticks += 1;
            let due = state.ticks % SETTLED_EVERY_TICKS == 0 || state.watches.iter().any(|w| !w.settled);
            let names: Vec<String> = state.watches.iter().filter(|w| w.sim.is_none() && w.target != "*" && w.udids.is_empty()).map(|w| w.target.clone()).collect();
            (due, names)
        };
        // Before the reading: on a loaded Mac the names take up to twenty seconds, and
        // what these rows do not show may have started since.
        let now = self.system.now_ms();
        let rows = if due { self.system.rows() } else { None };
        let mut found: Vec<(String, Vec<String>)> = Vec::new();
        if rows.is_some() {
            for name in names {
                let ids = if UDID.is_match(&name) { vec![name.clone()] } else { self.system.udids_named(&name) };
                found.push((name, ids));
            }
        }
        let mut state = self.state();
        if let Some(rows) = rows {
            let mut taken: HashSet<i64> = state.watches.iter().filter_map(|w| w.sim.map(|(pid, _)| pid)).collect();
            state.watches.retain_mut(|w| {
                if let Some((root, _)) = w.sim {
                    if !rows.iter().any(|r| r.pid == root && LAUNCHD_SIM.is_match(&r.command)) {
                        return false;
                    }
                } else {
                    if let Some((_, ids)) = found.iter().find(|(n, _)| *n == w.target) {
                        w.udids = ids.iter().map(|u| u.to_uppercase()).collect();
                    }
                    // A target that cannot be read is only claimed while its own command holds the place.
                    if w.target != "*" || (!w.placeless && w.ended_at.is_none()) {
                        claim(w, &rows, &mut taken, now);
                    }
                }
                self.lower(w, &rows, now);
                true
            });
        }
        state.watches.retain(|w| !w.over(now));
    }

    fn lower(&self, w: &mut Watch, rows: &[SimulatorRow], now: i64) {
        let Some((root, claimed_at)) = w.sim else { return };
        let mut tree = HashSet::from([root]);
        let mut grew = true;
        while grew {
            grew = false;
            for r in rows {
                if tree.contains(&r.ppid) && tree.insert(r.pid) {
                    grew = true;
                }
            }
        }
        let mut cpu = 0.0;
        for r in rows.iter().filter(|r| tree.contains(&r.pid)) {
            cpu += r.cpu_pct;
            if w.lowered.insert(r.pid) {
                self.system.background(r.pid);
            }
        }
        w.calm = if cpu < SETTLED_CPU_PCT { w.calm + 1 } else { 0 };
        if w.calm >= 2 || now - claimed_at > MAX_BOOT_MS {
            w.settled = true;
        }
    }
}

fn claim(w: &mut Watch, rows: &[SimulatorRow], taken: &mut HashSet<i64>, now: i64) {
    let since_start = (now - w.started_at) as f64 / 1000.0;
    for r in rows {
        let Some(udid) = LAUNCHD_SIM.captures(&r.command).map(|c| c[1].to_uppercase()) else { continue };
        // `ps` rounds ages down to the second.
        if taken.contains(&r.pid) || r.age_sec as f64 > since_start + 1.0 {
            continue;
        }
        if w.target != "*" && !w.udids.contains(&udid) {
            continue;
        }
        w.sim = Some((r.pid, now));
        taken.insert(r.pid);
        return;
    }
}
