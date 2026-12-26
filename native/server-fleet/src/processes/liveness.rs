//! `lib/pid-liveness.ts`: is this pid a live process, a zombie not counting.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use super::{js_space, misc, spawn, sys, tree};
use crate::api::processes::SpawnOptions;

/// `PidLivenessDeps`.
pub trait Probe: Send + Sync {
    /// `kill(pid, 0)`.
    fn reachable(&self, pid: u32) -> bool;
    fn has_proc_state(&self) -> bool;
    fn proc_state(&self, pid: u32) -> Option<char>;
    /// `pid -> stat` with one listing; `None` when it failed.
    fn ps_states(&self, pids: &[u32]) -> impl Future<Output = Option<HashMap<u32, String>>> + Send;
}

pub struct PidLiveness<P: Probe> {
    probe: P,
    zombies: Mutex<HashSet<u32>>,
}

impl<P: Probe> PidLiveness<P> {
    pub fn new(probe: P) -> Self {
        Self { probe, zombies: Mutex::default() }
    }

    fn zombies(&self) -> std::sync::MutexGuard<'_, HashSet<u32>> {
        self.zombies.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn reachable_by_kill(&self, pid: u32) -> bool {
        let reached = self.probe.reachable(pid);
        if !reached {
            self.zombies().remove(&pid);
        }
        reached
    }

    /// Synchronous and spawn-free.
    pub fn is_pid_alive(&self, pid: u32) -> bool {
        if !self.reachable_by_kill(pid) {
            return false;
        }
        if self.probe.has_proc_state() {
            return self.probe.proc_state(pid) != Some('Z');
        }
        !self.zombies().contains(&pid)
    }

    /// The live ones among `pids`, in the order first seen.
    pub async fn live_pids(&self, pids: &[u32]) -> Vec<u32> {
        let mut seen = HashSet::new();
        let reachable: Vec<u32> = pids.iter().copied().filter(|p| seen.insert(*p) && self.reachable_by_kill(*p)).collect();
        if self.probe.has_proc_state() {
            return reachable.into_iter().filter(|p| self.probe.proc_state(*p) != Some('Z')).collect();
        }
        if reachable.is_empty() {
            return reachable;
        }
        if let Some(states) = self.probe.ps_states(&reachable).await {
            let mut zombies = self.zombies();
            for pid in &reachable {
                if states.get(pid).is_some_and(|s| s.starts_with('Z')) {
                    zombies.insert(*pid);
                } else {
                    zombies.remove(pid);
                }
            }
        }
        let zombies = self.zombies();
        reachable.into_iter().filter(|p| !zombies.contains(p)).collect()
    }
}

/// `procStatState`: field 3 of `/proc/<pid>/stat`, after a name that may hold `)`.
pub fn proc_stat_state(stat: &str) -> Option<char> {
    let end = stat.rfind(')')?;
    stat[end + 1..].chars().nth(1)
}

fn read_proc_state(pid: u32) -> Option<char> {
    let bytes = std::fs::read(format!("/proc/{pid}/stat")).ok()?;
    proc_stat_state(&String::from_utf8_lossy(&bytes))
}

pub fn parse_states(text: &str) -> HashMap<u32, String> {
    text.split('\n').filter_map(tree::number_and_rest).filter_map(|(pid, rest)| Some((pid, rest.split(js_space).next()?.to_string()))).collect()
}

/// The real probes.
pub struct System {
    proc_fs: bool,
}

impl System {
    pub fn new() -> Self {
        Self { proc_fs: cfg!(target_os = "linux") && read_proc_state(std::process::id()).is_some() }
    }
}

impl Default for System {
    fn default() -> Self {
        Self::new()
    }
}

impl Probe for System {
    fn reachable(&self, pid: u32) -> bool {
        sys::reachable(i64::from(pid))
    }

    fn has_proc_state(&self) -> bool {
        self.proc_fs
    }

    fn proc_state(&self, pid: u32) -> Option<char> {
        read_proc_state(pid)
    }

    async fn ps_states(&self, pids: &[u32]) -> Option<HashMap<u32, String>> {
        misc::record_server_spawn("other", "pidLiveness", None);
        let list = pids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
        let argv: Vec<String> = vec!["ps".into(), "-o".into(), "pid=,stat=".into(), "-p".into(), list];
        let result = spawn::run_bounded(&argv, SpawnOptions { timeout: Duration::from_secs(3), ..Default::default() }).await;
        (!result.timed_out && !result.spawn_failed).then(|| parse_states(&result.stdout))
    }
}

/// The process-wide instance.
pub fn system() -> &'static PidLiveness<System> {
    static LIVENESS: OnceLock<PidLiveness<System>> = OnceLock::new();
    LIVENESS.get_or_init(|| PidLiveness::new(System::new()))
}

/// What `watchPidExits` is told about its rows.
pub trait Watched: Send + Sync + 'static {
    type Row: Send + 'static;
    fn pid_of(&self, row: &Self::Row) -> Option<u32>;
    /// Closed by someone else meanwhile: dropped without `on_gone`.
    fn settled(&self, row: &Self::Row) -> bool;
    fn on_gone(&self, row: Self::Row);
    fn live(&self, pids: Vec<u32>) -> impl Future<Output = HashSet<u32>> + Send {
        async move { system().live_pids(&pids).await.into_iter().collect() }
    }
}

struct Rows<R> {
    rows: Vec<R>,
    armed: bool,
}

/// `watchPidExits`: one timer and one probe per round for all the rows.
pub struct ExitWatch<W: Watched> {
    every: Duration,
    watched: Arc<W>,
    rows: Arc<Mutex<Rows<W::Row>>>,
}

impl<W: Watched> ExitWatch<W> {
    pub fn new(every: Duration, watched: W) -> Self {
        Self { every, watched: Arc::new(watched), rows: Arc::new(Mutex::new(Rows { rows: Vec::new(), armed: false })) }
    }

    pub fn add(&self, row: W::Row) {
        let mut rows = self.rows.lock().unwrap_or_else(|p| p.into_inner());
        rows.rows.push(row);
        if rows.armed {
            return;
        }
        rows.armed = true;
        drop(rows);
        let (every, watched, rows) = (self.every, self.watched.clone(), self.rows.clone());
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(every).await;
                let batch = std::mem::take(&mut rows.lock().unwrap_or_else(|p| p.into_inner()).rows);
                let live = watched.live(batch.iter().filter_map(|r| watched.pid_of(r)).collect()).await;
                let mut kept = Vec::new();
                for row in batch {
                    if watched.settled(&row) {
                        continue;
                    }
                    match watched.pid_of(&row) {
                        Some(pid) if live.contains(&pid) => kept.push(row),
                        _ => watched.on_gone(row),
                    }
                }
                let mut rows = rows.lock().unwrap_or_else(|p| p.into_inner());
                kept.append(&mut rows.rows);
                rows.rows = kept;
                if rows.rows.is_empty() {
                    rows.armed = false;
                    break;
                }
            }
        });
    }
}
