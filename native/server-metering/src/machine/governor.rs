//! Freezes process trees while Topics is over its budget
//! (`server/services/budget-governor.ts`).

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex};

use topics_server_shared::server::freeze_cause::FreezeCause;

use super::budget::{freeze_plan, FreezeKind, FreezeState, FreezeTarget};
use super::heat::weighing_commands;
use super::holds::{held_ms, longest_hold, may_hold, note_held};
use super::ports::{GovernorHost, ProcessTree};
use super::util::{js_round, lock};

pub const BUDGET_FREEZE_MAX_MS: f64 = 4.0 * 60_000.0;
pub const BUDGET_FREEZES_PER_RUN: u32 = 2;
pub const FROZEN_NOTE: &str = "Congelata per carico: riprende da sola quando la macchina scende.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Signal {
    Stop,
    Continue,
}

impl Signal {
    pub fn name(self) -> &'static str {
        match self {
            Signal::Stop => "SIGSTOP",
            Signal::Continue => "SIGCONT",
        }
    }
}

type Hook = Arc<dyn Fn() + Send + Sync>;
#[derive(Clone, Default)]
pub struct FreezableRun {
    pub id: String,
    pub pid: i32,
    pub name: String,
    pub task_id: Option<String>,
    pub started_at: f64,
    pub tree_kb: Option<f64>,
    pub queued: bool,
    pub on_freeze: Option<Hook>,
    /// Told which brake let it go.
    pub on_thaw: Option<Arc<dyn Fn(FreezeCause) + Send + Sync>>,
}

/// In registration order.
static RUNS: LazyLock<Mutex<Vec<FreezableRun>>> = LazyLock::new(Mutex::default);
/// Whoever keeps runs of its own, asked at every reading: their weight and their
/// place in the queue change while they last. `None` once it is gone.
type RunSource = Box<dyn Fn() -> Option<Vec<FreezableRun>> + Send + Sync>;
static SOURCES: LazyLock<Mutex<Vec<RunSource>>> = LazyLock::new(Mutex::default);
static ACTIVE: LazyLock<Mutex<Option<Arc<BudgetGovernor>>>> = LazyLock::new(Mutex::default);

fn upsert(list: &mut Vec<FreezableRun>, run: FreezableRun) {
    match list.iter_mut().find(|r| r.id == run.id) {
        Some(slot) => *slot = run,
        None => list.push(run),
    }
}

/// Returns the call that takes the run out again.
pub fn register_freezable_run(run: FreezableRun) -> impl FnOnce() {
    let id = run.id.clone();
    upsert(&mut lock(&RUNS), run);
    move || lock(&RUNS).retain(|r| r.id != id)
}

pub fn reset_freezable_runs() {
    lock(&RUNS).clear();
}

/// The runs of `source` are weighed, counted and stopped like the registered ones.
pub fn add_freezable_source(source: impl Fn() -> Option<Vec<FreezableRun>> + Send + Sync + 'static) {
    lock(&SOURCES).push(Box::new(source));
}

pub fn freezable_runs() -> Vec<FreezableRun> {
    let mut runs = lock(&RUNS).clone();
    lock(&SOURCES).retain(|source| {
        let Some(list) = source() else { return false };
        list.into_iter().for_each(|run| upsert(&mut runs, run));
        true
    });
    runs
}

/// Memory of the largest check tree, in GB.
pub fn live_check_tree_gb() -> Option<f64> {
    let kb = freezable_runs().iter().map(|r| r.tree_kb.unwrap_or(0.0)).fold(0.0, f64::max);
    (kb > 0.0).then_some((kb * 1024.0) / 1e9)
}

pub fn set_active_budget_governor(governor: Option<Arc<BudgetGovernor>>) {
    *lock(&ACTIVE) = governor;
}

pub fn active_frozen_count() -> usize {
    lock(&ACTIVE).as_ref().map_or(0, |g| g.frozen_count())
}

/// The frozen runs a new card has to wait for: the checks of the cards. The
/// command of a chat is not one of them: while Topics stays over its budget some
/// command is always stopped, and the queue would never move again.
pub fn active_frozen_check_count() -> usize {
    let frozen = lock(&ACTIVE).as_ref().map(|g| g.frozen_ids()).unwrap_or_default();
    freezable_runs().iter().filter(|r| frozen.contains(&r.id)).count()
}

/// Stops or continues a whole tree: the group, then the descendants, twice on
/// the way down so that a child born in between is caught.
pub fn signal_process_tree(pid: i32, signal: Signal, tree: &dyn ProcessTree) {
    if pid <= 0 {
        return;
    }
    #[cfg(unix)]
    {
        let number = if signal == Signal::Stop { libc::SIGSTOP } else { libc::SIGCONT };
        // SAFETY: a signal to a positive pid or to its group; a dead one is an error we ignore.
        let hit = |target: i32| unsafe {
            libc::kill(target, number);
        };
        if signal == Signal::Stop {
            hit(-pid);
            let mut seen = HashSet::new();
            for _ in 0..2 {
                let fresh: Vec<i32> = tree.descendants(pid).into_iter().filter(|p| *p > 0 && !seen.contains(p)).collect();
                if fresh.is_empty() {
                    break;
                }
                for p in fresh {
                    seen.insert(p);
                    hit(p);
                }
            }
        } else {
            tree.descendants(pid).into_iter().filter(|p| *p > 0).for_each(hit);
            hit(-pid);
        }
    }
    #[cfg(not(unix))]
    let _ = (signal, tree);
}

#[derive(Default)]
struct State {
    freeze: FreezeState,
    frozen_since: HashMap<String, f64>,
    /// When each one goes on whatever the load.
    until: HashMap<String, f64>,
    immune: HashSet<String>,
    freeze_counts: HashMap<String, u32>,
    noted: HashSet<String>,
    commands: Vec<FreezableRun>,
}

/// Blocking: sample it from a blocking thread.
pub struct BudgetGovernor {
    host: Arc<dyn GovernorHost>,
    /// One sample or thaw at a time.
    state: Mutex<State>,
    /// Read without waiting for a sample in flight.
    frozen: Mutex<Vec<String>>,
    /// The first of the `until`, read the same way.
    next_release: Mutex<Option<f64>>,
}

impl BudgetGovernor {
    pub fn new(host: Arc<dyn GovernorHost>) -> Self {
        Self { host, state: Mutex::default(), frozen: Mutex::default(), next_release: Mutex::default() }
    }

    pub fn frozen_count(&self) -> usize {
        lock(&self.frozen).len()
    }

    pub fn frozen_ids(&self) -> Vec<String> {
        lock(&self.frozen).clone()
    }

    fn publish(&self, state: &State) {
        *lock(&self.frozen) = state.freeze.frozen.clone();
        *lock(&self.next_release) = state.freeze.frozen.iter().filter_map(|id| state.until.get(id)).copied().reduce(f64::min);
    }

    fn apply(&self, state: &mut State, id: &str, signal: Signal) {
        let check = freezable_runs().into_iter().find(|r| r.id == id);
        // Only an agent's command is work time: a stopped check is not.
        let is_command = check.is_none();
        let run = check.or_else(|| state.commands.iter().find(|r| r.id == id).cloned());
        let Some(run) = run else {
            // Gone from the registry: its root has exited, its children may still be stopped.
            if signal == Signal::Continue {
                state.frozen_since.remove(id);
                state.until.remove(id);
                self.host.release(id);
            }
            return;
        };
        if signal == Signal::Stop && self.host.record(id, run.pid).is_err() {
            return;
        }
        if self.host.signal_tree(run.pid, signal).is_err() {
            if signal == Signal::Stop {
                self.host.release(id);
            }
            return;
        }
        if signal == Signal::Stop {
            let now = self.host.now_ms();
            let hold = longest_hold(&run, now, BUDGET_FREEZE_MAX_MS);
            state.frozen_since.insert(id.to_string(), now);
            state.until.insert(id.to_string(), now + hold);
            // A shorter one is measured on its work already, and does not use up the two.
            if hold >= BUDGET_FREEZE_MAX_MS {
                let count = state.freeze_counts.entry(id.to_string()).or_insert(0);
                *count += 1;
                if *count >= BUDGET_FREEZES_PER_RUN {
                    state.immune.insert(id.to_string());
                }
            }
            if let Some(hook) = &run.on_freeze {
                hook();
            }
            if let Some(task) = run.task_id.as_deref().filter(|t| is_command && !t.is_empty()) {
                self.host.work_frozen(task, run.pid);
            }
            self.host.log(&format!("congelo \"{}\" per carico: Topics e' sopra il budget da due letture", run.name));
            if let Some(task) = run.task_id.as_deref().filter(|t| !t.is_empty()) {
                if state.noted.insert(id.to_string()) {
                    self.host.note(task, FROZEN_NOTE);
                }
            }
        } else {
            self.host.release(id);
            if let Some(hook) = &run.on_thaw {
                hook(FreezeCause::Cpu);
            }
            if let Some(task) = run.task_id.as_deref().filter(|t| is_command && !t.is_empty()) {
                self.host.work_thawed(task, run.pid);
            }
            let now = self.host.now_ms();
            let (since, until) = (state.frozen_since.remove(id), state.until.remove(id));
            let held = since.map_or(0.0, |since| now - since);
            note_held(&run, held, now);
            let waited_enough = until.zip(since).is_some_and(|(until, since)| now >= until && until - since < BUDGET_FREEZE_MAX_MS);
            // In pieces or at once, nobody waits for more than that.
            if waited_enough && held_ms(&run) >= BUDGET_FREEZE_MAX_MS {
                state.immune.insert(id.to_string());
            }
            let why = if waited_enough { "ha gia' aspettato quanto ha lavorato" } else { "Topics e' rientrato nel budget" }; // allow-italian: the log of this brake
            self.host.log(&format!("scongelo \"{}\" dopo {} s: {why}", run.name, topics_server_core::js::number(js_round(held / 1000.0)))); // allow-italian: same log
        }
    }

    fn release_expired(&self, state: &mut State) {
        let now = self.host.now_ms();
        for id in state.freeze.frozen.clone() {
            let (Some(since), Some(until)) = (state.frozen_since.get(&id), state.until.get(&id)) else { continue };
            if now < *until {
                continue;
            }
            if until - since >= BUDGET_FREEZE_MAX_MS {
                state.immune.insert(id.clone());
            }
            state.freeze.frozen.retain(|f| *f != id);
            self.apply(state, &id, Signal::Continue);
        }
    }

    fn refresh_commands(&self, state: &mut State, over: bool) {
        let holds_one = state.freeze.frozen.iter().any(|id| state.commands.iter().any(|r| r.id == *id));
        if !over && !holds_one {
            // Only when the host can list them: without the list there is nothing to forget.
            state.commands.clear();
            return;
        }
        let Some(Ok(list)) = self.host.agent_commands() else { return };
        let mut fresh: Vec<FreezableRun> = Vec::new();
        for run in list {
            upsert(&mut fresh, run);
        }
        // A frozen one stays as it was stopped: its thaw hook knows since when.
        for id in &state.freeze.frozen {
            if let Some(known) = state.commands.iter().find(|r| r.id == *id) {
                upsert(&mut fresh, known.clone());
            }
        }
        state.commands = fresh;
    }

    /// Checks and commands under one rule of weight; a frozen one stays, or
    /// nobody would continue it.
    fn targets(&self, state: &State, over: bool) -> Vec<FreezeTarget> {
        // Weighed only when something may be stopped.
        let seen = if over { self.host.load_table() } else { None };
        let frozen = &state.freeze.frozen;
        let now = self.host.now_ms();
        let weighed = |list: Vec<FreezableRun>| match &seen {
            Some((rows, launcher)) => weighing_commands(list, rows, launcher, frozen),
            None => list.into_iter().filter(|r| frozen.contains(&r.id)).collect(),
        };
        let target = |kind| move |r: FreezableRun| FreezeTarget { kind, started_at: r.started_at, hold: longest_hold(&r, now, BUDGET_FREEZE_MAX_MS), id: r.id };
        let checks = freezable_runs().into_iter().filter(|r| (!r.queued && !state.immune.contains(&r.id) && may_hold(r, now)) || frozen.contains(&r.id));
        // A frozen one stays in even when immune: the plan must still see it alive to thaw it.
        let commands = state.commands.iter().filter(|r| (!state.immune.contains(&r.id) && may_hold(r, now)) || frozen.contains(&r.id)).cloned();
        let mut targets: Vec<FreezeTarget> = weighed(checks.collect()).into_iter().map(target(FreezeKind::Check)).collect();
        targets.extend(weighed(commands.collect()).into_iter().map(target(FreezeKind::AgentCommand)));
        targets
    }

    pub fn sample_once(&self) {
        let mut state = lock(&self.state);
        let reading = self.host.read();
        self.release_expired(&mut state);
        self.publish(&state);
        let Some((used, budget, at)) = reading else { return };
        let over = used > budget;
        self.refresh_commands(&mut state, over);
        let targets = self.targets(&state, over);
        let held = state.freeze.frozen.clone();
        let plan = freeze_plan(used, budget, &targets, at, &state.freeze);
        state.freeze = plan.state;
        if let Some(id) = plan.freeze {
            self.apply(&mut state, &id, Signal::Stop);
        }
        // A run that ended while stopped: what it left stopped is continued from the ledger.
        for id in held.iter().filter(|id| plan.thaw.as_ref() != Some(id) && !state.freeze.frozen.contains(id)).cloned().collect::<Vec<_>>() {
            self.apply(&mut state, &id, Signal::Continue);
        }
        if let Some(id) = plan.thaw {
            self.apply(&mut state, &id, Signal::Continue);
        }
        self.publish(&state);
    }

    /// In how many ms somebody has waited enough; `None` with nobody held. The beats are ten
    /// seconds apart, and late when the computer is loaded.
    pub fn release_in(&self) -> Option<f64> {
        let next = *lock(&self.next_release);
        next.map(|at| (at - self.host.now_ms()).max(0.0))
    }

    /// Lets go who has waited enough, without a new reading.
    pub fn release_due(&self) {
        let mut state = lock(&self.state);
        self.release_expired(&mut state);
        self.publish(&state);
    }

    pub fn thaw_all(&self) {
        let mut state = lock(&self.state);
        let frozen: Vec<String> = state.freeze.frozen.drain(..).rev().collect();
        self.publish(&state);
        for id in frozen {
            self.apply(&mut state, &id, Signal::Continue);
        }
    }
}

#[cfg(test)]
mod work_clock_tests {
    use super::super::heat::HeatRow;
    use super::*;

    #[derive(Default)]
    struct Machine {
        over: std::sync::atomic::AtomicBool,
        at: std::sync::atomic::AtomicU64,
        said: Mutex<Vec<String>>,
        causes: Arc<Mutex<Vec<FreezeCause>>>,
    }

    impl GovernorHost for Machine {
        fn read(&self) -> Option<(f64, f64, Option<f64>)> {
            let at = self.at.fetch_add(1, std::sync::atomic::Ordering::SeqCst) as f64 * 15_000.0;
            let used = if self.over.load(std::sync::atomic::Ordering::SeqCst) { 0.9 } else { 0.1 };
            Some((used, 0.5, Some(at)))
        }
        fn signal_tree(&self, _pid: i32, _signal: Signal) -> Result<(), String> {
            Ok(())
        }
        fn log(&self, _message: &str) {}
        fn load_table(&self) -> Option<(Vec<HeatRow>, String)> {
            // The command, and the two checks one test registers.
            let busy = |pid| HeatRow { pid, ppid: 1, pgid: pid, command: "busy".into(), cpu_pct: 100.0 };
            Some((vec![busy(4), busy(5), busy(41)], String::new()))
        }
        fn agent_commands(&self) -> Option<Result<Vec<FreezableRun>, String>> {
            let causes = self.causes.clone();
            let on_thaw = Some(Arc::new(move |cause| lock(&causes).push(cause)) as Arc<dyn Fn(FreezeCause) + Send + Sync>);
            Some(Ok(vec![FreezableRun { id: "cmd:41".into(), pid: 41, task_id: Some("c1".into()), on_thaw, ..Default::default() }]))
        }
        fn work_frozen(&self, task_id: &str, pid: i32) {
            lock(&self.said).push(format!("frozen {task_id} {pid}"));
        }
        fn work_thawed(&self, task_id: &str, pid: i32) {
            lock(&self.said).push(format!("thawed {task_id} {pid}"));
        }
    }

    #[test]
    fn a_frozen_command_of_a_card_stops_its_work_clock_until_it_is_let_go() {
        let machine = Arc::new(Machine::default());
        let governor = BudgetGovernor::new(machine.clone());
        machine.over.store(true, std::sync::atomic::Ordering::SeqCst);
        for _ in 0..4 {
            governor.sample_once();
        }
        assert_eq!(*lock(&machine.said), ["frozen c1 41"]);
        machine.over.store(false, std::sync::atomic::Ordering::SeqCst);
        governor.thaw_all();
        assert_eq!(*lock(&machine.said), ["frozen c1 41", "thawed c1 41"]);
        assert_eq!(*lock(&machine.causes), [FreezeCause::Cpu], "this brake is about the processor, not about swap");
    }

    #[test]
    fn a_frozen_command_of_a_chat_is_not_a_check_the_queue_waits_for() {
        let machine = Arc::new(Machine::default());
        let governor = Arc::new(BudgetGovernor::new(machine.clone()));
        machine.over.store(true, std::sync::atomic::Ordering::SeqCst);
        set_active_budget_governor(Some(governor.clone()));
        for _ in 0..4 {
            governor.sample_once();
        }
        assert_eq!((active_frozen_count(), active_frozen_check_count()), (1, 0));
        // Two checks: the governor never stops the last tree still running.
        let first = register_freezable_run(FreezableRun { id: "lint".into(), pid: 4, ..Default::default() });
        let second = register_freezable_run(FreezableRun { id: "typecheck".into(), pid: 5, ..Default::default() });
        for _ in 0..4 {
            governor.sample_once();
        }
        assert_eq!((active_frozen_count(), active_frozen_check_count()), (2, 1));
        first();
        second();
        set_active_budget_governor(None);
    }
}
