//! `server/services/review-checks-brakes.ts`: what holds a new command back on a
//! loaded machine, what stops every round when the server goes away, and the
//! interruption of the youngest heavy round under sustained swap.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use topics_server_core::js;

use super::cancel::Cancel;
use super::gate::{ChecksInterrupted, InterruptReason};
use super::text::{fixed1, head16, round};
use crate::ports::checks::{lock, BoxFuture, ChecksHost, FreezableRun, HeldMemory, LogLevel, SwapVerdict};

const WAIT_MAX_MS: i64 = 30 * 60_000;
/// The valve of the memory floor: shorter than the others, it is no emergency.
const WAIT_CALM_MAX_MS: i64 = 3 * 60_000;
const POLL_MS: i64 = 5_000;
/// `CHECKS_MEM_FLOOR_DEFAULT_GB`, when the setting cannot be read.
const FLOOR_DEFAULT_GB: f64 = 3.0;
/// A server that just started does not fail open into sustained swap.
pub const BOOT_GRACE_MS: i64 = 10 * 60_000;
/// One release per window across rounds, while the released command still runs.
pub const RELEASE_SPACING_MS: i64 = 120_000;
pub const LOAD_CEILING_PER_CORE: f64 = 2.0;
/// Above this no command starts, whatever was already waited: no budget opens it.
const LOAD_HARD_CEILING_PER_CORE: f64 = 3.0;

type Reading<T> = Arc<dyn Fn() -> Option<T> + Send + Sync>;

/// The readings a round waits on. Each answers `None` when it could not be taken,
/// and is asked again at every poll.
#[derive(Clone)]
pub struct MemoryFloor {
    pub held: Reading<HeldMemory>,
    pub swap: Reading<SwapVerdict>,
    /// 0 switches the floor off.
    pub floor_gb: Reading<f64>,
    pub load_per_core: Option<Reading<f64>>,
    pub booted_at: Option<Reading<i64>>,
    pub max_wait_ms: Option<i64>,
    pub poll_ms: Option<i64>,
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub sleep: Arc<dyn Fn(i64) -> BoxFuture<()> + Send + Sync>,
}

impl MemoryFloor {
    pub fn new(held: Reading<HeldMemory>, swap: Reading<SwapVerdict>, floor_gb: Reading<f64>) -> Self {
        Self {
            held,
            swap,
            floor_gb,
            load_per_core: None,
            booted_at: None,
            max_wait_ms: None,
            poll_ms: None,
            now: Arc::new(js::now_ms),
            sleep: Arc::new(|ms| Box::pin(tokio::time::sleep(Duration::from_millis(ms.max(0) as u64)))),
        }
    }
}

/// The floor the server mounts. Off macOS there is no free-memory reading to trust,
/// so the brakes let everything through. `booted_at`: when this process started.
pub fn server_checks_memory_floor(held: Reading<HeldMemory>, swap: Reading<SwapVerdict>, floor_gb: Reading<f64>, load_per_core: Reading<f64>, booted_at: i64) -> MemoryFloor {
    let held = if cfg!(target_os = "macos") { held } else { Arc::new(|| Some(HeldMemory::default())) };
    let mut floor = MemoryFloor::new(held, swap, floor_gb);
    floor.load_per_core = Some(load_per_core);
    floor.booted_at = Some(Arc::new(move || Some(booted_at)));
    floor
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaitReason {
    Swap,
    Load,
    Measuring,
    Room,
    Spacing,
    Turn,
}

impl WaitReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Swap => "swap",
            Self::Load => "load",
            Self::Measuring => "measuring",
            Self::Room => "room",
            Self::Spacing => "spacing",
            Self::Turn => "turn",
        }
    }
}

/// Milliseconds a round already waited, one clock per budget.
#[derive(Debug, Clone, Copy, Default)]
pub struct Spent {
    pub calm_floor: i64,
    pub load: i64,
    pub other: i64,
}

impl Spent {
    fn of(&mut self, reason: Option<WaitReason>) -> &mut i64 {
        match reason {
            Some(WaitReason::Room) => &mut self.calm_floor,
            Some(WaitReason::Load) => &mut self.load,
            _ => &mut self.other,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct DecisionInput {
    pub held: HeldMemory,
    pub swap: SwapVerdict,
    pub floor_gb: f64,
    pub load_per_core: Option<f64>,
    /// The latest release of another round: when, and whether it still runs.
    pub other_release: Option<(i64, bool)>,
    pub older_waiter: bool,
    pub now: i64,
    pub spent: Spent,
    pub max_wait_ms: i64,
    pub since_boot_ms: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReleaseDecision {
    pub release: bool,
    pub wait: Option<WaitReason>,
    /// Released although something still holds.
    pub anyway: bool,
    pub held_by: Option<WaitReason>,
    pub budget_ms: i64,
    pub spent_ms: i64,
}

fn over_load(i: &DecisionInput) -> bool {
    i.load_per_core.is_some_and(|l| l > LOAD_CEILING_PER_CORE)
}

fn hold_reason(i: &DecisionInput) -> Option<WaitReason> {
    if i.swap.sustained {
        return Some(WaitReason::Swap);
    }
    if over_load(i) && i.spent.load < i.max_wait_ms {
        return Some(WaitReason::Load);
    }
    if i.other_release.is_some_and(|(at, running)| running && i.now - at < RELEASE_SPACING_MS) {
        return Some(WaitReason::Spacing);
    }
    if i.floor_gb > 0.0 {
        match i.held.held_gb {
            None => return Some(WaitReason::Measuring),
            Some(gb) if gb < i.floor_gb => return Some(WaitReason::Room),
            Some(_) => {}
        }
    }
    i.older_waiter.then_some(WaitReason::Turn)
}

/// Start, wait and why, or start anyway because the budget of that reason is over.
pub fn release_decision(i: &DecisionInput) -> ReleaseDecision {
    let held_by = hold_reason(i);
    let budget_ms = if held_by == Some(WaitReason::Room) { WAIT_CALM_MAX_MS.min(i.max_wait_ms) } else { i.max_wait_ms };
    let spent_ms = *i.spent.clone().of(held_by);
    let go = ReleaseDecision { release: true, wait: None, anyway: false, held_by: None, budget_ms, spent_ms };
    if !i.held.measurable {
        return go;
    }
    let boot_grace = held_by == Some(WaitReason::Swap) && i.since_boot_ms.is_some_and(|ms| (0..BOOT_GRACE_MS).contains(&ms));
    let overloaded = i.load_per_core.is_some_and(|l| l > LOAD_HARD_CEILING_PER_CORE);
    if overloaded && (held_by.is_none() || spent_ms >= budget_ms) {
        return ReleaseDecision { release: false, wait: Some(WaitReason::Load), held_by: Some(WaitReason::Load), budget_ms: i.max_wait_ms, spent_ms: i.spent.load, ..go };
    }
    if spent_ms >= budget_ms && !boot_grace {
        return ReleaseDecision { anyway: held_by.is_some(), held_by, ..go };
    }
    if held_by.is_some() {
        return ReleaseDecision { release: false, wait: held_by, held_by, ..go };
    }
    if over_load(i) {
        return ReleaseDecision { anyway: true, held_by: Some(WaitReason::Load), budget_ms: i.max_wait_ms, spent_ms: i.spent.load, ..go };
    }
    go
}

struct LastRelease {
    round: u64,
    name: String,
    at: i64,
    running: Arc<AtomicBool>,
}

struct Waiting {
    round: u64,
    since: i64,
    by_load: bool,
    task_id: Option<String>,
}

#[derive(Default)]
struct State {
    rounds: u64,
    last_release: Option<LastRelease>,
    waiting: Vec<Waiting>,
    /// Interruptions per delivery `task@commit`, until a verdict is recorded.
    interruptions: HashMap<String, u32>,
    /// Cards whose command was just killed: their round stops once.
    interrupted: HashSet<String>,
}

/// The state Bun keeps in module variables: one per server.
pub struct Brakes {
    pub(crate) host: Arc<dyn ChecksHost>,
    stopping: AtomicBool,
    state: Mutex<State>,
}

/// Held while a released command runs: other rounds are spaced from it.
#[derive(Default)]
pub struct Release(Option<Arc<AtomicBool>>);

impl Drop for Release {
    fn drop(&mut self) {
        if let Some(running) = &self.0 {
            running.store(false, Ordering::SeqCst);
        }
    }
}

fn delivery_key(task_id: &str, commit: Option<&str>) -> String {
    format!("{task_id}@{}", commit.unwrap_or(""))
}

impl Brakes {
    pub fn new(host: Arc<dyn ChecksHost>) -> Arc<Self> {
        Arc::new(Self { host, stopping: AtomicBool::new(false), state: Mutex::default() })
    }

    /// The card of each round waiting to start a command.
    pub fn memory_waiting(&self) -> Vec<Option<String>> {
        lock(&self.state).waiting.iter().map(|w| w.task_id.clone()).collect()
    }

    /// Would a command started now have to wait for the machine?
    pub fn memory_brake_holds(&self, floor: Option<&MemoryFloor>) -> bool {
        let Some(floor) = floor else { return false };
        let reason = hold_reason(&DecisionInput {
            held: (floor.held)().unwrap_or_default(),
            swap: (floor.swap)().unwrap_or_default(),
            floor_gb: (floor.floor_gb)().unwrap_or(0.0),
            load_per_core: floor.load_per_core.as_ref().and_then(|f| f()),
            other_release: None,
            older_waiter: false,
            now: 0,
            spent: Spent::default(),
            max_wait_ms: 1,
            since_boot_ms: None,
        });
        matches!(reason, Some(WaitReason::Swap | WaitReason::Load | WaitReason::Room))
    }

    /// The waiter of one round: its budgets are spent across all its commands.
    pub fn memory_waiter(self: &Arc<Self>, floor: Option<MemoryFloor>, signal: Option<Cancel>, task_id: Option<String>) -> MemoryWaiter {
        let round = {
            let mut state = lock(&self.state);
            state.rounds += 1;
            state.rounds
        };
        MemoryWaiter { brakes: self.clone(), floor, signal, task_id, round, spent: Mutex::default() }
    }

    pub fn stopping(&self) -> bool {
        self.stopping.load(Ordering::SeqCst)
    }

    pub fn check_stopping(&self, signal: Option<&Cancel>) -> Result<(), ChecksInterrupted> {
        if self.stopping() {
            return Err(ChecksInterrupted(InterruptReason::Shutdown));
        }
        if signal.is_some_and(Cancel::is_cancelled) {
            return Err(ChecksInterrupted(InterruptReason::Cancelled));
        }
        Ok(())
    }

    /// Kills every running tree and lets no round start another command. Resolves
    /// once the signals are sent, with how many trees.
    pub async fn stop_review_checks(&self) -> usize {
        self.stopping.store(true, Ordering::SeqCst);
        let live = self.host.freezable_runs();
        let mut kills = tokio::task::JoinSet::new();
        for run in &live {
            kills.spawn(self.host.kill_tree_and_group(run.pid));
        }
        while kills.join_next().await.is_some() {}
        live.len()
    }

    /// Once, for a round whose command the swap brake just killed.
    pub fn check_interrupted(&self, task_id: Option<&str>) -> Result<(), ChecksInterrupted> {
        match task_id {
            Some(id) if !id.is_empty() && lock(&self.state).interrupted.remove(id) => Err(ChecksInterrupted(InterruptReason::Swap)),
            _ => Ok(()),
        }
    }

    /// How often this delivery was interrupted with no verdict yet: above zero its
    /// restart is the same delivery and does not realign on main.
    pub fn delivery_interruptions(&self, task_id: &str, commit: Option<&str>) -> u32 {
        lock(&self.state).interruptions.get(&delivery_key(task_id, commit)).copied().unwrap_or(0)
    }

    /// A verdict was recorded for the card.
    pub fn forget_delivery(&self, task_id: &str) {
        let mut state = lock(&self.state);
        state.interrupted.remove(task_id);
        let prefix = delivery_key(task_id, None);
        state.interruptions.retain(|key, _| !key.starts_with(&prefix));
    }
}

fn duration(ms: i64) -> String {
    if ms < 90_000 { format!("{} s", secs(ms as f64)) } else { format!("{} min", round(ms as f64 / 60_000.0)) }
}

fn secs(ms: f64) -> i64 {
    round(ms / 1000.0)
}

fn gb(n: Option<f64>) -> String {
    n.map_or("?".into(), fixed1)
}

pub struct MemoryWaiter {
    brakes: Arc<Brakes>,
    floor: Option<MemoryFloor>,
    signal: Option<Cancel>,
    task_id: Option<String>,
    round: u64,
    spent: Mutex<Spent>,
}

/// Takes the round out of the waiting list however the wait ends.
struct Queued<'a>(&'a MemoryWaiter);

impl Drop for Queued<'_> {
    fn drop(&mut self) {
        lock(&self.0.brakes.state).waiting.retain(|w| w.round != self.0.round);
    }
}

impl MemoryWaiter {
    fn warn(&self, line: String) {
        self.brakes.host.log(LogLevel::Warn, &format!("[review-checks] {line}"));
    }

    /// What it waits for, said once per reason.
    fn say_wait(&self, name: &str, reason: WaitReason, i: &DecisionInput) {
        let why = match reason {
            WaitReason::Swap => format!("the Mac is in sustained swap ({})", self.brakes.host.swap_signs(&i.swap)),
            WaitReason::Load => format!("the Mac load is over {} per core", js::number(LOAD_CEILING_PER_CORE)),
            WaitReason::Spacing => {
                let last = lock(&self.brakes.state).last_release.as_ref().map(|r| (r.name.clone(), r.at));
                let (other, at) = last.unwrap_or(("?".into(), i.now));
                format!("\"{other}\" of another delivery started {} s ago, one release per 2 min", secs((i.now - at) as f64))
            }
            WaitReason::Turn => "another delivery has been waiting longer, it starts first".into(),
            WaitReason::Measuring => format!("free memory measured for {} s of the 120 s window", secs(i.held.covered_ms)),
            WaitReason::Room => format!("lowest free memory of the last 2 min {} GB, under the {} GB floor", gb(i.held.held_gb), js::number(i.floor_gb)),
        };
        self.warn(format!("\"{name}\" waits: {why}"));
    }

    fn say_anyway(&self, name: &str, held_by: WaitReason, waited: i64, d: &ReleaseDecision) {
        let said = match held_by {
            WaitReason::Swap => "still in swap",
            WaitReason::Load => "still over the load ceiling",
            WaitReason::Room => "no room",
            WaitReason::Measuring => "still measuring free memory",
            WaitReason::Spacing => "still spaced from another delivery",
            WaitReason::Turn => "still waiting its turn",
        };
        self.warn(format!("{said} after {} (round: {} of a {} budget): \"{name}\" starts anyway", duration(waited), duration(d.spent_ms), duration(d.budget_ms)));
    }

    /// Returns when `name` may start. The answer is held while the command runs.
    pub async fn wait(&self, name: &str) -> Release {
        let Some(floor) = &self.floor else { return Release::default() };
        let max_wait_ms = floor.max_wait_ms.unwrap_or(WAIT_MAX_MS);
        let poll_ms = floor.poll_ms.unwrap_or(POLL_MS).max(1);
        let from = (floor.now)();
        lock(&self.brakes.state).waiting.push(Waiting { round: self.round, since: from, by_load: false, task_id: self.task_id.clone() });
        let _queued = Queued(self);
        let mut said: Option<WaitReason> = None;
        let mut since_at = from;
        let mut waited_for: Option<WaitReason> = None;
        loop {
            let now = (floor.now)();
            let spent = {
                let mut spent = lock(&self.spent);
                if waited_for.is_some() {
                    *spent.of(waited_for) += now - since_at;
                }
                *spent
            };
            since_at = now;
            let mut input = DecisionInput {
                held: (floor.held)().unwrap_or_default(),
                swap: (floor.swap)().unwrap_or_default(),
                floor_gb: (floor.floor_gb)().unwrap_or(FLOOR_DEFAULT_GB),
                load_per_core: floor.load_per_core.as_ref().and_then(|f| f()),
                other_release: None,
                older_waiter: false,
                now,
                spent,
                max_wait_ms,
                since_boot_ms: floor.booted_at.as_ref().and_then(|f| f()).map(|at| now - at),
            };
            let decision = {
                // One look and one release at a time: two rounds never leave on the same reading.
                let mut state = lock(&self.brakes.state);
                input.other_release = state.last_release.as_ref().filter(|r| r.round != self.round).map(|r| (r.at, r.running.load(Ordering::SeqCst)));
                let over = over_load(&input);
                input.older_waiter = state.waiting.iter().any(|w| w.round != self.round && w.since < from && !(over && w.by_load));
                let decision = release_decision(&input);
                if self.brakes.stopping() || self.signal.as_ref().is_some_and(Cancel::is_cancelled) {
                    return Release::default();
                }
                if decision.release {
                    let running = Arc::new(AtomicBool::new(true));
                    state.last_release = Some(LastRelease { round: self.round, name: name.to_string(), at: now, running: running.clone() });
                    drop(state);
                    let waited = now - from;
                    match decision.held_by {
                        Some(held_by) if decision.anyway => self.say_anyway(name, held_by, waited, &decision),
                        _ if said.is_some() => self.warn(format!("\"{name}\" starts after {} s", secs(waited as f64))),
                        _ => {}
                    }
                    return Release(Some(running));
                }
                if let Some(me) = state.waiting.iter_mut().find(|w| w.round == self.round) {
                    me.by_load = decision.wait == Some(WaitReason::Load);
                }
                decision
            };
            waited_for = decision.wait;
            if decision.wait != said {
                said = decision.wait;
                if let Some(reason) = decision.wait {
                    self.say_wait(name, reason, &input);
                }
            }
            (floor.sleep)(poll_ms).await;
        }
    }
}

// ---- the swap brake ----

/// `SWAP_EPISODE_CALM_MS` of `shared/swap-freeze.ts`.
const EPISODE_CALM_MS: i64 = 5 * 60_000;
pub const SWAP_INTERRUPT_SPACING_MS: i64 = 120_000;
/// Interrupted twice, a delivery runs to the end.
pub const SWAP_INTERRUPTS_PER_DELIVERY: u32 = 2;
/// What a kill gives back is what the tree holds now, not its peak.
pub const SWAP_VICTIM_MIN_GB: f64 = 1.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SwapSkip {
    Spacing,
    NoHeavyRun,
    Exhausted,
}

impl SwapSkip {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Spacing => "spacing",
            Self::NoHeavyRun => "noHeavyRun",
            Self::Exhausted => "exhausted",
        }
    }
}

fn tree_gb(run: &FreezableRun) -> f64 {
    run.tree_kb().unwrap_or(0.0) * 1024.0 / 1e9
}

fn is_heavy(run: &FreezableRun) -> bool {
    run.task_id.as_deref().is_some_and(|t| !t.is_empty()) && tree_gb(run) >= SWAP_VICTIM_MIN_GB
}

fn round_start(run: &FreezableRun) -> i64 {
    run.round_started_at.unwrap_or(run.started_at)
}

/// The youngest heavy round, whose rerun wastes the least. `last_action_at` is the
/// latest act of any lever on the swap, not only of this one.
pub fn swap_victim(
    sustained: bool,
    runs: &[Arc<FreezableRun>],
    now: i64,
    last_action_at: Option<i64>,
    interruptions: impl Fn(&str, Option<&str>) -> u32,
) -> Result<Option<Arc<FreezableRun>>, SwapSkip> {
    if !sustained {
        return Ok(None);
    }
    if last_action_at.is_some_and(|at| now - at < SWAP_INTERRUPT_SPACING_MS) {
        return Err(SwapSkip::Spacing);
    }
    let mut heavy = runs.iter().filter(|r| is_heavy(r)).peekable();
    if heavy.peek().is_none() {
        return Err(SwapSkip::NoHeavyRun);
    }
    heavy
        .filter(|r| interruptions(r.task_id.as_deref().unwrap_or(""), r.commit.as_deref()) < SWAP_INTERRUPTS_PER_DELIVERY)
        .reduce(|a, b| if round_start(b) > round_start(a) { b } else { a })
        .cloned()
        .map(Some)
        .ok_or(SwapSkip::Exhausted)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SwapBrakeOutcome {
    pub interrupted: bool,
    pub skipped: Option<SwapSkip>,
}

type Note = Box<dyn Fn(&str, &str) -> Result<(), String> + Send + Sync>;

pub struct SwapBrakeDeps {
    /// Starts the kill of the tree and returns: `Processes::kill_tree_and_group` on a task.
    pub kill: Box<dyn Fn(u32) + Send + Sync>,
    /// A service note on the card. Its failure does not stop the brake.
    pub note: Note,
    pub now: Box<dyn Fn() -> i64 + Send + Sync>,
}

/// Asked on every beat, after the memory was sampled.
pub struct SwapBrake {
    brakes: Arc<Brakes>,
    deps: SwapBrakeDeps,
    last_interrupt_at: Option<i64>,
    episode_since: Option<i64>,
    calm_since: Option<i64>,
    said_nothing: bool,
    said_exhausted: bool,
}

impl SwapBrake {
    pub fn new(brakes: Arc<Brakes>, deps: SwapBrakeDeps) -> Self {
        Self { brakes, deps, last_interrupt_at: None, episode_since: None, calm_since: None, said_nothing: false, said_exhausted: false }
    }

    fn log(&self, line: String) {
        self.brakes.host.log(LogLevel::Log, &format!("[checks-swap] {line}"));
    }

    pub fn tick(&mut self, verdict: &SwapVerdict, runs: &[Arc<FreezableRun>], last_foreign_action_at: Option<i64>) -> SwapBrakeOutcome {
        let now = (self.deps.now)();
        if !verdict.sustained {
            let Some(since) = self.episode_since else { return SwapBrakeOutcome::default() };
            let calm = *self.calm_since.get_or_insert(now);
            if now - calm >= EPISODE_CALM_MS {
                self.log(format!("swap no longer sustained after {} s", secs((calm - since) as f64)));
                (self.episode_since, self.calm_since, self.said_nothing, self.said_exhausted) = (None, None, false, false);
            }
            return SwapBrakeOutcome::default();
        }
        self.calm_since = None;
        self.episode_since.get_or_insert(now);
        let signs = self.brakes.host.swap_signs(verdict);
        let last = self.last_interrupt_at.max(last_foreign_action_at);
        let victim = match swap_victim(true, runs, now, last, |task, commit| self.brakes.delivery_interruptions(task, commit)) {
            Ok(Some(victim)) => victim,
            Ok(None) => return SwapBrakeOutcome::default(),
            Err(skipped) => {
                self.say_skipped(skipped, &signs, runs);
                return SwapBrakeOutcome { interrupted: false, skipped: Some(skipped) };
            }
        };
        let task_id = victim.task_id.clone().unwrap_or_default();
        self.last_interrupt_at = Some(now);
        let n = {
            let mut state = lock(&self.brakes.state);
            let n = state.interruptions.entry(delivery_key(&task_id, victim.commit.as_deref())).or_default();
            *n += 1;
            let n = *n;
            state.interrupted.insert(task_id.clone());
            n
        };
        (self.deps.kill)(victim.pid);
        let held = fixed1(tree_gb(&victim));
        self.log(format!(
            "interrupted \"{}\" of {} (round started {} s ago, tree {held} GB): {signs}; interruption {n} of {SWAP_INTERRUPTS_PER_DELIVERY}",
            victim.name,
            head16(&task_id, 8),
            secs((now - round_start(&victim)) as f64),
        ));
        let note = format!(
            "Check interrotti, non rossi: {} e `{}` teneva {held} GB. \
             Nessun verdetto registrato: il giro riparte da solo quando il Mac è fuori dallo swap e c'è memoria per il primo comando da 2 minuti. \
             Interruzione {n} di {SWAP_INTERRUPTS_PER_DELIVERY}: dopo la seconda il giro va fino in fondo comunque.",
            self.brakes.host.swap_reason(verdict),
            victim.name,
        );
        let _ = (self.deps.note)(&task_id, &note);
        SwapBrakeOutcome { interrupted: true, skipped: None }
    }

    /// Once per episode.
    fn say_skipped(&mut self, skipped: SwapSkip, signs: &str, runs: &[Arc<FreezableRun>]) {
        let min = js::number(SWAP_VICTIM_MIN_GB);
        if skipped == SwapSkip::NoHeavyRun && !self.said_nothing {
            self.said_nothing = true;
            self.log(format!("swap sustained ({signs}) and no Topics check tree holds >= {min} GB: nothing to interrupt"));
        }
        if skipped == SwapSkip::Exhausted && !self.said_exhausted {
            self.said_exhausted = true;
            for run in runs.iter().filter(|r| is_heavy(r)) {
                let task = head16(run.task_id.as_deref().unwrap_or(""), 8);
                self.log(format!("\"{}\" of {task} not interrupted: already interrupted {SWAP_INTERRUPTS_PER_DELIVERY} times on this commit, it runs to the end", run.name));
            }
        }
    }
}
