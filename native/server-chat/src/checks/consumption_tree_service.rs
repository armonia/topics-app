//! `server/services/consumption-tree.ts`: THE CONSUMPTION TREE, COMPUTED WHEN
//! SOMEBODY LOOKS. One window for everything, so the rows can be checked against
//! the machine: two process tables with the kernel's tick counters taken at the
//! same instant. A process born inside the window brings all its CPU, one that
//! ended inside it is read on the parent that reaped it. The nesting is
//! `consumption_tree`, the billing is the flat view's own.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, PoisonError};

use indexmap::IndexMap;
use topics_server_core::js::now_ms;
use topics_server_core::server_jobs::{is_gone, unit_key_of, EndedJob};

use super::consumption_tree::*;
use super::reaped_by_pid::{ReapRow, ReapedByPid};
use super::session_attribution::{AttrRoot, AttrRow};
use super::session_consumption::{ConsumptionReading, ConsumptionTable};
use super::shared_consumption_tree::*;

/// A base older than this would average a long past into "now".
const MAX_WINDOW_MS: i64 = 60_000;
/// Tables closer than this give too few ticks to divide.
const MIN_WINDOW_MS: i64 = 1_000;

#[derive(Debug, Clone)]
pub struct TreeRow {
    pub pid: i64,
    pub ppid: i64,
    pub mem_kb: f64,
    pub cpu_seconds: f64,
    pub command: String,
}

#[derive(Debug, Clone)]
pub struct TreeTable {
    pub at: i64,
    pub rows: Vec<TreeRow>,
    /// `(busy, total)` ticks of the whole machine.
    pub ticks: Option<(f64, f64)>,
    /// CPU seconds of the children each pid has reaped, read with the table.
    pub child_seconds: Option<HashMap<i64, f64>>,
    pub roots: Vec<AttrRoot>,
    pub cores: f64,
}

/// Where the tree's sources come from. All blocking.
pub trait ConsumptionTreeDeps {
    /// `max_age_ms`: how old the table may be; without it, as old as its source keeps one.
    fn table(&self, max_age_ms: Option<i64>) -> Option<TreeTable>;
    /// The flat view's computation on the tree's own table.
    fn compute(&self, table: &ConsumptionTable, ran_keys: &[String]) -> ConsumptionReading;
    fn memory_used_mb(&self) -> Option<f64>;
    fn started_at(&self, pid: i64) -> Option<i64>;
    fn responsible_of(&self, pid: i64) -> Option<i64>;
    fn quota(&self) -> HashMap<String, f64>;
    fn queued_commands(&self) -> Vec<QueuedCommand>;
    fn queued_cards(&self) -> Vec<QueuedCardRow>;
    fn is_cloud(&self, machine: &str) -> bool;
    /// Commands the server started that have ended, with the CPU they used.
    fn ended_jobs(&self) -> Vec<EndedJob> {
        Vec::new()
    }
    fn project_of_pid(&self, _pid: i64) -> Option<String> {
        None
    }
    fn supervised_pids(&self) -> HashSet<i64> {
        HashSet::new()
    }
}

#[derive(Default)]
struct State {
    previous: Option<TreeTable>,
    last: Option<ConsumptionTreeAnswer>,
    /// A measured answer of another reader, for a first look that has none.
    seed: Option<ConsumptionTreeAnswer>,
    /// `MAX_WINDOW_MS` unless this reader waits longer between its two tables.
    max_window_ms: Option<i64>,
    reaped_by: ReapedByPid,
}

/// One per process: the window's base is memory, and N viewers share one computation.
#[derive(Default)]
pub struct ConsumptionTreeService {
    /// Held across a computation: whoever reads meanwhile gets the same answer after it.
    state: Mutex<State>,
}

/// A seed older than this says nothing about now.
const SEED_TTL_MS: i64 = 10 * 60_000;

impl ConsumptionTreeService {
    /// A reader whose two tables may be further apart than a viewer's.
    pub fn with_max_window(max_window_ms: i64) -> Self {
        Self { state: Mutex::new(State { max_window_ms: Some(max_window_ms), ..State::default() }) }
    }

    /// Hands this reader a measured answer to show until it has its own.
    pub fn seed(&self, answer: ConsumptionTreeAnswer) {
        self.state.lock().unwrap_or_else(PoisonError::into_inner).seed = Some(answer);
    }

    /// The whole tree, or the branch of one session (a node id or a chat key). Blocking.
    pub fn read(&self, deps: &dyn ConsumptionTreeDeps, session: Option<&str>) -> ConsumptionTreeAnswer {
        let answer = {
            let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            let answer = compute(&mut state, deps);
            let measured = state.seed.as_ref().filter(|seed| answer.window_s.is_none() && answer.at - seed.at <= SEED_TTL_MS);
            measured.cloned().unwrap_or(answer)
        };
        let Some(session) = session else { return answer };
        let root = answer.root.as_ref().and_then(|root| find_branch(root, session)).cloned();
        ConsumptionTreeAnswer { root, over_pct: None, ..answer }
    }
}

fn compute(state: &mut State, deps: &dyn ConsumptionTreeDeps) -> ConsumptionTreeAnswer {
    // The last answer had no CPU: the table shared with the other readers is the same one for seconds, and would
    // give the same answer. A new one is read as soon as the window is wide enough.
    let no_window_yet = state.last.as_ref().is_some_and(|last| last.window_s.is_none());
    let Some(t) = deps.table(no_window_yet.then_some(MIN_WINDOW_MS)) else { return ConsumptionTreeAnswer { at: now_ms(), window_s: None, root: None, over_pct: None } };
    if let (Some(last), Some(prev)) = (&state.last, &state.previous) {
        if t.at - prev.at < MIN_WINDOW_MS {
            return last.clone();
        }
    }
    let base = state.previous.take().filter(|p| t.at - p.at <= state.max_window_ms.unwrap_or(MAX_WINDOW_MS));
    let dt = base.as_ref().map(|b| (t.at - b.at) as f64 / 1000.0);
    let before: HashMap<i64, f64> = base.iter().flat_map(|b| &b.rows).map(|r| (r.pid, r.cpu_seconds)).collect();
    let rows: Vec<AttrRow> = t
        .rows
        .iter()
        .map(|r| {
            // A pid the base did not list (or one recycled) started inside the window: all its CPU is in it.
            let spent = before.get(&r.pid).filter(|was| **was <= r.cpu_seconds).map_or(r.cpu_seconds, |was| r.cpu_seconds - was);
            AttrRow { pid: r.pid, ppid: r.ppid, mem_kb: r.mem_kb, command: r.command.clone(), cpu: dt.map(|dt| (spent / dt) * 100.0) }
        })
        .collect();
    if base.is_none() {
        state.reaped_by.reset();
    }
    let reap_rows: Vec<ReapRow> = t.rows.iter().map(|r| ReapRow { pid: r.pid, ppid: r.ppid, cpu_seconds: r.cpu_seconds }).collect();
    let read = |pid: i64| t.child_seconds.as_ref().and_then(|c| c.get(&pid).copied());
    let reaped_seconds = state.reaped_by.observe(&reap_rows, &read, &is_gone);
    let mut reaped: HashMap<i64, f64> = reaped_seconds.into_iter().map(|(pid, s)| (pid, dt.map_or(0.0, |dt| (s / dt) * 100.0))).collect();

    // A command that ended inside the window is billed to who ran it, and taken off whoever reaped it.
    let mut finished: IndexMap<String, f64> = IndexMap::new();
    let mut bill = |job: &EndedJob, cpu: f64| {
        if cpu > 0.0 {
            *finished.entry(unit_key_of(&job.owner)).or_default() += cpu;
        }
    };
    if let (Some(base), Some(dt)) = (base.as_ref(), dt) {
        let mut unmeasured: IndexMap<i64, Vec<EndedJob>> = IndexMap::new();
        for job in deps.ended_jobs().into_iter().filter(|e| e.at > base.at && e.at <= t.at) {
            let Some(seconds) = job.cpu_seconds else {
                unmeasured.entry(job.reaper).or_default().push(job);
                continue;
            };
            let mut cpu = ((seconds - seconds_of_tree(base, job.pid)).max(0.0) / dt) * 100.0;
            if t.child_seconds.is_some() && base.child_seconds.is_some() {
                let reaped_by_it = reaped.get(&job.reaper).copied().unwrap_or(0.0);
                cpu = cpu.min(reaped_by_it);
                reaped.insert(job.reaper, reaped_by_it - cpu);
            }
            bill(&job, cpu);
        }
        // Commands with no figure of their own share what their parent reaped, by how long each ran in the window.
        for (reaper, jobs) in unmeasured {
            let Some(reaped_by_it) = reaped.get(&reaper).copied().filter(|r| *r != 0.0) else { continue };
            let ran: Vec<f64> = jobs.iter().map(|e| (e.at - e.started_at.max(base.at)).max(1) as f64).collect();
            let whole: f64 = ran.iter().sum();
            for (job, ran) in jobs.iter().zip(&ran) {
                bill(job, (reaped_by_it * ran) / whole);
            }
            reaped.remove(&reaper);
        }
    }

    let table = ConsumptionTable { rows, roots: t.roots.clone(), cores: t.cores };
    let ran_keys: Vec<String> = finished.keys().cloned().collect();
    let reading = deps.compute(&table, &ran_keys);
    let memory = deps.memory_used_mb();
    let supervised = deps.supervised_pids();
    let quota = deps.quota();
    let (queued_commands, queued_cards) = (deps.queued_commands(), deps.queued_cards());
    let built = build_consumption_tree(&TreeInput {
        reading: &reading,
        rows: &table.rows,
        cores: t.cores,
        reaped: &reaped,
        finished: &finished,
        reaped_measured: t.child_seconds.is_some() && base.as_ref().is_some_and(|b| b.child_seconds.is_some()),
        project_of_pid: &|pid| deps.project_of_pid(pid),
        supervised: &supervised,
        total_cpu_pct: base.as_ref().and_then(|b| busy_pct(b.ticks, t.ticks)),
        total_mem_mb: memory,
        started_at: &|pid| deps.started_at(pid),
        responsible_of: &|pid| deps.responsible_of(pid),
        quota: &quota,
        queued_commands: &queued_commands,
        queued_cards: &queued_cards,
        is_cloud: &|machine| deps.is_cloud(machine),
    });
    let answer = ConsumptionTreeAnswer { at: t.at, window_s: dt, root: Some(built.root), over_pct: built.over_pct };
    state.previous = Some(t);
    state.last = Some(answer.clone());
    answer
}

/// What a table had already counted of a pid's tree: its own time, its live
/// descendants' and what they reaped.
fn seconds_of_tree(table: &TreeTable, root: i64) -> f64 {
    let mut kids: HashMap<i64, Vec<i64>> = HashMap::new();
    for r in &table.rows {
        kids.entry(r.ppid).or_default().push(r.pid);
    }
    let by_pid: HashMap<i64, &TreeRow> = table.rows.iter().map(|r| (r.pid, r)).collect();
    let mut seconds = 0.0;
    let mut stack = vec![root];
    let mut seen = HashSet::new();
    while let Some(pid) = stack.pop() {
        let Some(row) = by_pid.get(&pid) else { continue };
        if !seen.insert(pid) {
            continue;
        }
        seconds += row.cpu_seconds + table.child_seconds.as_ref().and_then(|c| c.get(&pid)).copied().unwrap_or(0.0);
        stack.extend(kids.get(&pid).into_iter().flatten());
    }
    seconds
}

/// `busyPctBetween` without its rounding: the quadrature needs the fraction.
fn busy_pct(a: Option<(f64, f64)>, b: Option<(f64, f64)>) -> Option<f64> {
    let ((busy_a, total_a), (busy_b, total_b)) = (a?, b?);
    let (busy, total) = (busy_b - busy_a, total_b - total_a);
    if !(total > 0.0) || busy < 0.0 {
        return None;
    }
    Some(((busy / total) * 100.0).clamp(0.0, 100.0))
}
