//! Topics keeps the computer usable by itself (`server/services/machine-heat.ts`):
//! one reading of the machine and one ladder of remedies, mildest first.
//!
//!   1. compiles and static checks move to the efficiency cores (never tests);
//!   2. new cards wait, or go to another machine;
//!   3. turns that start by themselves go one at a time (the turn ceiling);
//!   4. work that can resume is paused, hobby projects first.
//!
//! Nothing here kills, and a person's message is never asked anything. When the
//! machine cools down, everything comes back a step and a few jobs at a time.
//! Waiting only helps when the load is ours: with somebody else's, only step 1
//! stays. A job is paused once per episode, or a build that heats the computer
//! by itself would be stopped again the moment it resumes, for ever.

mod jobs;
mod ladder;
mod sensors;
mod weight;
mod words;

#[cfg(test)]
mod tests;

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

pub use jobs::{
    agent_processes, cause_kind_of, classify_command, heat_targets, tool_name, weighing_commands, CauseKind, HeatKind, HeatOwners, HeatProcess, HeatRow, PausableJob,
    PersonalShells, ShellProcesses, TargetsInput,
};
pub use ladder::{judge_heat, HeatSample, OwnShare, Verdict};
pub use sensors::{parse_gpu_percent, parse_thermal_state};
pub use weight::{weighs_most, GoneCpu, Heaviest, Weight};
pub use words::heat_signal_it;

use super::holds::{held_ms, longest_hold, may_hold, note_held};
use super::util::{js_round, lock};
use jobs::{loads_this_computer, ON_CPU_PCT};
use weight::STANDS_OUT_CPU_PCT;
use ladder::{step_heat, HeatAverage, HeatState, MAX_PAUSE_MS, RESUME_PER_TICK, STUCK_AFTER_MS};

/// Shorter runs teach nothing about when the next one ends.
const MIN_RECORDED_MS: i64 = 30_000;
/// A reading older than this says nothing about now: the beat is every ten seconds.
const READING_KEPT_MS: i64 = 60_000;

#[derive(Debug, Clone, PartialEq)]
pub struct HeatCause {
    pub name: String,
    /// `None`: no word for it, the cause is not named.
    pub kind: Option<CauseKind>,
    pub project: Option<String>,
    pub session_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PausedJob {
    pub name: String,
    pub project: Option<String>,
    pub session_key: Option<String>,
}

/// `HeatSnapshot` of `shared/machine-heat.ts`.
#[derive(Debug, Clone, PartialEq)]
pub struct HeatSnapshot {
    /// Remedies in force, cumulative, 0 to 4.
    pub level: u8,
    /// When the current episode began.
    pub since: Option<i64>,
    /// The one piece of agents' work that weighs most, when nothing else on the
    /// computer weighs more.
    pub cause: Option<HeatCause>,
    /// Since when the cause has been running.
    pub cause_since: Option<i64>,
    /// What weighs most on the whole computer, Topics included.
    pub heaviest: Option<Heaviest>,
    /// Paused jobs plus turns in line for the computer to cool.
    pub waiting: usize,
    /// When the cause is expected to end, from its past durations.
    pub resume_at: Option<i64>,
    pub paused: Vec<PausedJob>,
    /// Set once the remedies have not been enough for ten minutes.
    pub stuck_since: Option<i64>,
    /// How the person knows the server's computer.
    pub machine: &'static str,
}

impl HeatSnapshot {
    pub fn calm(machine: &'static str) -> Self {
        HeatSnapshot { level: 0, since: None, cause: None, cause_since: None, heaviest: None, waiting: 0, resume_at: None, paused: Vec::new(), stuck_since: None, machine }
    }

    pub fn to_json(&self) -> Value {
        let cause = self.cause.as_ref().map(|c| {
            json!({ "name": c.name, "kind": c.kind.map(CauseKind::as_str), "project": c.project, "sessionKey": c.session_key })
        });
        let paused: Vec<Value> =
            self.paused.iter().map(|p| json!({ "name": p.name, "project": p.project, "sessionKey": p.session_key })).collect();
        let mut body = json!({
            "level": self.level, "since": self.since, "cause": cause, "resumeAt": self.resume_at, "paused": paused,
            "stuckSince": self.stuck_since, "machine": self.machine,
        });
        // A calm computer has nothing to explain.
        if self.level > 0 {
            body["causeSince"] = self.cause_since.into();
            body["heaviest"] = self.heaviest.as_ref().map(|h| json!({ "kind": h.kind.as_str(), "name": h.name })).into();
            body["waiting"] = self.waiting.into();
        }
        body
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Choice {
    Pause,
    Leave,
}

/// The computer the ladder reads and acts on. Blocking.
pub trait HeatHost: Send + Sync {
    fn now_ms(&self) -> i64;
    fn cores(&self) -> f64;
    fn machine(&self) -> &'static str;
    fn sample(&self) -> HeatSample;
    /// Agent-owned processes, from the fleet's last table.
    fn processes(&self) -> Vec<HeatProcess>;
    /// Moves one process to the efficiency cores, or back.
    fn efficiency(&self, pid: i64, on: bool);
    /// A slowed process that is no longer among the agents' ones: it leaves the books.
    fn forget(&self, _pid: i64) {}
    /// The switch in the settings; off, every remedy is undone and nothing is read.
    fn enabled(&self) -> bool {
        true
    }
    /// What weighs most on the whole computer; `None` when it cannot tell.
    fn heaviest(&self) -> Option<Heaviest> {
        None
    }
    /// Turns in line for the computer to cool.
    fn turns_waiting(&self) -> usize {
        0
    }
    /// Commands that survive a pause.
    fn pausable(&self) -> Vec<PausableJob>;
    fn pause(&self, job: &PausableJob) -> Result<(), String>;
    fn resume(&self, job: &PausableJob) -> Result<(), String>;
    /// Past durations of a job: the only honest source of an end time.
    fn durations(&self, _key: &str) -> Vec<i64> {
        Vec::new()
    }
    fn record_duration(&self, _key: &str, _ms: i64) {}
    fn changed(&self, _snapshot: &HeatSnapshot) {}
    fn log(&self, _line: &str) {}
}

struct Paused {
    job: PausableJob,
    at: i64,
    /// When it goes on whatever the heat.
    until: i64,
    /// By the owner's choice: stays paused until the computer is calm.
    chosen: bool,
}

struct Timed {
    pid: i64,
    key: String,
    since: i64,
}

#[derive(Default)]
struct State {
    heat: HeatState,
    average: HeatAverage,
    own_share: OwnShare,
    /// Pid and name, so a recycled pid is not taken for the one that was moved.
    demoted: Vec<(i64, String)>,
    paused: Vec<Paused>,
    exempt_jobs: HashSet<String>,
    exempt_sessions: HashSet<String>,
    /// The owner answered this episode: not asked again.
    answered: bool,
    timed: Vec<Timed>,
    cause: Option<(i64, HeatCause)>,
    announced: Option<HeatSnapshot>,
}

/// What is read without waiting for a beat in flight.
struct Seen {
    view: HeatSnapshot,
    level: u8,
    paused_ids: Vec<String>,
    /// The first of the `until`.
    next_release: Option<i64>,
    /// The mean the ladder judged last, and when.
    reading: Option<(i64, HeatSample)>,
}

/// Blocking: call `tick`, `choose`, `resume_session`, `resume_all` and `restore` from a blocking thread.
pub struct MachineHeat {
    host: Arc<dyn HeatHost>,
    /// One beat, answer or undo at a time.
    state: Mutex<State>,
    seen: Mutex<Seen>,
}

fn key_of(p: &HeatProcess) -> String {
    format!("{}|{}", p.root.as_deref().unwrap_or(""), p.name)
}

fn median(mut list: Vec<i64>) -> Option<i64> {
    list.sort_unstable();
    list.get(list.len() / 2).copied()
}

fn paused_jobs(state: &State) -> Vec<PausedJob> {
    let shown = |p: &Paused| PausedJob { name: p.job.name.clone(), project: p.job.project.clone(), session_key: p.job.session_key.clone() };
    state.paused.iter().map(shown).collect()
}

impl MachineHeat {
    pub fn new(host: Arc<dyn HeatHost>) -> Self {
        let view = HeatSnapshot::calm(host.machine());
        Self { host, state: Mutex::default(), seen: Mutex::new(Seen { view, level: 0, paused_ids: Vec::new(), next_release: None, reading: None }) }
    }

    pub fn snapshot(&self) -> HeatSnapshot {
        lock(&self.seen).view.clone()
    }

    pub fn level(&self) -> u8 {
        lock(&self.seen).level
    }

    /// The machine as the last beat measured it; `None` with the ladder off or
    /// when the beats have stopped coming.
    pub fn reading(&self) -> Option<HeatSample> {
        let (at, sample) = lock(&self.seen).reading?;
        (self.host.now_ms() - at < READING_KEPT_MS).then_some(sample)
    }

    /// The jobs this ladder holds stopped: no other brake may take them, or its
    /// thaw would resume them.
    pub fn paused_ids(&self) -> Vec<String> {
        lock(&self.seen).paused_ids.clone()
    }

    fn note_paused(&self, state: &State) {
        let mut seen = lock(&self.seen);
        seen.paused_ids = state.paused.iter().map(|p| p.job.id.clone()).collect();
        seen.next_release = state.paused.iter().map(|p| p.until).min();
    }

    /// Times every heavy process, so the next run of the same job has an estimate.
    fn learn(&self, state: &mut State, processes: &[HeatProcess], at: i64) {
        let mut ended = Vec::new();
        state.timed.retain(|t| {
            let runs = processes.iter().any(|p| p.pid == t.pid && key_of(p) == t.key);
            if !runs && at - t.since >= MIN_RECORDED_MS {
                ended.push((t.key.clone(), at - t.since));
            }
            runs
        });
        for (key, ms) in ended {
            self.host.record_duration(&key, ms);
        }
        for p in processes.iter().filter(|p| p.kind != HeatKind::Other || p.cpu_pct >= ON_CPU_PCT) {
            if !state.timed.iter().any(|t| t.pid == p.pid) {
                state.timed.push(Timed { pid: p.pid, key: key_of(p), since: at });
            }
        }
    }

    fn resume(&self, state: &mut State, id: &str) {
        let Some(at) = state.paused.iter().position(|p| p.job.id == id) else { return };
        let entry = state.paused.remove(at);
        let now = self.host.now_ms();
        note_held(&entry.job.run, (now - entry.at) as f64, now as f64);
        // An error: it exited meanwhile.
        if self.host.resume(&entry.job).is_ok() {
            self.host.log(&format!("resumed {}", entry.job.name));
        }
        self.note_paused(state);
    }

    fn resume_where(&self, state: &mut State, which: impl Fn(&Paused) -> bool) {
        let ids: Vec<String> = state.paused.iter().filter(|p| which(p)).map(|p| p.job.id.clone()).collect();
        for id in ids {
            self.resume(state, &id);
        }
    }

    fn pause(&self, state: &mut State, job: PausableJob, at: i64, chosen: bool) -> bool {
        // An error: gone before it could be stopped.
        if self.host.pause(&job).is_err() {
            return false;
        }
        self.host.log(&format!("paused {} {}", job.name, if chosen { "by the owner's choice" } else { "for load" }));
        let hold = if chosen { MAX_PAUSE_MS } else { longest_hold(&job.run, at as f64, MAX_PAUSE_MS as f64) as i64 };
        state.paused.push(Paused { job, at, until: at + hold, chosen });
        self.note_paused(state);
        true
    }

    /// What a pause would cool: stopping a wait or a launch elsewhere frees nothing and costs its time.
    fn weighing(&self) -> Vec<PausableJob> {
        let mut jobs = self.host.pausable();
        jobs.retain(|j| loads_this_computer(j.cpu_pct));
        jobs
    }

    fn pause_one(&self, state: &mut State, at: i64) {
        let mut candidates = self.weighing();
        candidates.retain(|j| {
            may_hold(&j.run, at as f64)
                && !state.paused.iter().any(|p| p.job.id == j.id)
                && !state.exempt_jobs.contains(&j.id)
                && !j.session_key.as_ref().is_some_and(|key| state.exempt_sessions.contains(key))
        });
        candidates.sort_by(|a, b| b.hobby.cmp(&a.hobby).then(b.cpu_pct.total_cmp(&a.cpu_pct)));
        if let Some(job) = candidates.into_iter().next() {
            self.pause(state, job, at, false);
        }
    }

    fn speed_up_all(&self, state: &mut State) {
        for (pid, _) in std::mem::take(&mut state.demoted) {
            self.host.efficiency(pid, false);
        }
    }

    fn forget_episode(state: &mut State) {
        state.exempt_jobs.clear();
        state.exempt_sessions.clear();
        state.answered = false;
    }

    fn remedy(&self, state: &mut State, processes: &[HeatProcess], at: i64) {
        let alive: HashSet<i64> = processes.iter().map(|p| p.pid).collect();
        let (kept, gone): (Vec<_>, Vec<_>) = std::mem::take(&mut state.demoted).into_iter().partition(|(pid, _)| alive.contains(pid));
        state.demoted = kept;
        for (pid, _) in gone {
            self.host.forget(pid);
        }
        if state.heat.level >= 1 {
            for p in processes.iter().filter(|p| p.kind == HeatKind::Compile) {
                let known = state.demoted.iter().position(|(pid, _)| *pid == p.pid);
                if known.is_some_and(|i| state.demoted[i].1 == p.name) {
                    continue;
                }
                self.host.efficiency(p.pid, true);
                match known {
                    Some(i) => state.demoted[i].1.clone_from(&p.name),
                    None => state.demoted.push((p.pid, p.name.clone())),
                }
            }
        } else {
            self.speed_up_all(state);
            Self::forget_episode(state);
            self.resume_where(state, |p| p.chosen);
        }
        self.resume_over(state, at);
        if state.heat.level >= 4 {
            if state.heat.hot_since.is_some() {
                self.pause_one(state, at);
            }
            return;
        }
        // Back a few at a time, never all in the same second.
        let back: Vec<String> = state.paused.iter().filter(|p| !p.chosen).take(RESUME_PER_TICK).map(|p| p.job.id.clone()).collect();
        for id in back {
            // Had its pause: stepping down again must not be the start of the next one.
            if state.heat.level > 0 {
                state.exempt_jobs.insert(id.clone());
            }
            self.resume(state, &id);
        }
    }

    /// Those that have waited enough. One held for as long as it had worked may be held again once
    /// it has worked more; after the longest pause, in pieces or at once, it is left alone.
    fn resume_over(&self, state: &mut State, at: i64) {
        let longest = |p: &Paused| p.until - p.at >= MAX_PAUSE_MS || held_ms(&p.job.run) + (at - p.at) as f64 >= MAX_PAUSE_MS as f64;
        let over: Vec<(String, bool)> = state.paused.iter().filter(|p| at >= p.until).map(|p| (p.job.id.clone(), longest(p))).collect();
        for (id, full) in over {
            if full {
                state.exempt_jobs.insert(id.clone());
            }
            self.resume(state, &id);
        }
    }

    /// In how many ms somebody has waited enough; `None` with nobody paused.
    pub fn release_in(&self) -> Option<f64> {
        let next = lock(&self.seen).next_release;
        next.map(|at| (at - self.host.now_ms()).max(0) as f64)
    }

    /// Lets go who has waited enough, between two beats.
    pub fn release_due(&self) {
        let state = &mut *lock(&self.state);
        self.resume_over(state, self.host.now_ms());
    }

    fn describe(&self, state: &mut State, processes: &[HeatProcess], at: i64) -> HeatSnapshot {
        if state.heat.level == 0 {
            state.cause = None;
            return HeatSnapshot::calm(self.host.machine());
        }
        let top = jobs::heaviest(processes);
        // The named cause stays while it is still close to the heaviest: the
        // line must not change job at every reading.
        let held = state.cause.as_ref().and_then(|(pid, _)| {
            processes.iter().find(|p| p.pid == *pid && p.cpu_pct >= ON_CPU_PCT && p.cpu_pct * 1.5 >= top.map_or(0.0, |t| t.cpu_pct))
        });
        let chosen = held.or(top.filter(|t| t.cpu_pct >= ON_CPU_PCT));
        state.cause = chosen.map(|p| {
            let project = p.root.as_deref().and_then(|r| r.rsplit('/').next()).filter(|n| !n.is_empty()).map(str::to_string);
            (p.pid, HeatCause { name: p.name.clone(), kind: cause_kind_of(p), project, session_key: p.session_key.clone() })
        });
        // Named only when it is what weighs: a small build beside a busy browser is not why the computer is slow.
        let heaviest = self.host.heaviest();
        let chosen = chosen.filter(|p| match (&heaviest, cause_kind_of(p)) {
            (None, _) => true,
            (Some(most), Some(kind)) => most.kind == Weight::Work(kind),
            (Some(most), None) => most.kind == Weight::Agents && p.cpu_pct * 2.0 >= most.cpu_pct,
        });
        if chosen.is_none() {
            state.cause = None;
        }
        let running = chosen.and_then(|p| state.timed.iter().find(|t| t.pid == p.pid));
        let ends = running.and_then(|t| Some(t.since + median(self.host.durations(&t.key))?));
        let heat = state.heat;
        let stuck = heat.since.filter(|since| !state.answered && heat.level >= 2 && heat.hot_since.is_some() && at - since >= STUCK_AFTER_MS);
        HeatSnapshot {
            level: heat.level,
            since: heat.since,
            cause: state.cause.as_ref().map(|(_, cause)| cause.clone()),
            // Past its usual length the estimate is wrong: nothing rather than a stale time.
            cause_since: running.map(|t| t.since),
            // Tenths of a core move at every beat: only whose it is counts as a change.
            heaviest: heaviest.filter(|most| most.cpu_pct >= STANDS_OUT_CPU_PCT).map(|most| Heaviest { cpu_pct: 0.0, ..most }),
            waiting: state.paused.len() + self.host.turns_waiting(),
            resume_at: ends.filter(|end| *end > at),
            paused: paused_jobs(state),
            stuck_since: stuck.map(|since| since + STUCK_AFTER_MS),
            machine: self.host.machine(),
        }
    }

    fn show(&self, state: &State, view: HeatSnapshot) {
        let mut seen = lock(&self.seen);
        seen.level = state.heat.level;
        seen.view = view;
    }

    /// Says the view, unless it only differs by the seconds of the estimate.
    fn announce(&self, state: &mut State) {
        let view = self.snapshot();
        let said = HeatSnapshot { resume_at: view.resume_at.map(|at| js_round(at as f64 / 60_000.0) as i64), ..view.clone() };
        if state.announced.as_ref() != Some(&said) {
            state.announced = Some(said);
            self.host.changed(&view);
        }
    }

    fn undo(&self, state: &mut State) {
        self.resume_where(state, |_| true);
        self.speed_up_all(state);
        Self::forget_episode(state);
        state.average = HeatAverage::default();
        state.own_share = OwnShare::default();
        state.heat = HeatState::default();
        state.cause = None;
        self.show(state, HeatSnapshot::calm(self.host.machine()));
    }

    pub fn tick(&self) {
        let state = &mut *lock(&self.state);
        if !self.host.enabled() {
            lock(&self.seen).reading = None;
            if state.heat.level > 0 || !state.paused.is_empty() || !state.demoted.is_empty() {
                self.undo(state);
                self.announce(state);
            }
            return;
        }
        let sample = self.host.sample();
        let processes = self.host.processes();
        let at = self.host.now_ms();
        // What is held stopped reads zero: it still counts as ours, or pausing it
        // would look like the load was never ours.
        let ours = processes.iter().map(|p| p.cpu_pct).sum::<f64>() + state.paused.iter().map(|p| p.job.cpu_pct).sum::<f64>();
        let (mean, own_pct) = state.average.add(sample, ours / self.host.cores().max(1.0), at);
        let matters = state.own_share.judge(own_pct, at) || sample.memory_pressure;
        lock(&self.seen).reading = Some((at, mean));
        let before = state.heat.level;
        state.heat = step_heat(state.heat, judge_heat(&mean), at, if matters { 4 } else { 1 });
        if state.heat.level != before {
            let read = |v: Option<f64>| v.map_or("?".into(), |v| format!("{v:.0}"));
            let (cpu, gpu) = (read(sample.cpu_pct), read(sample.gpu_pct));
            self.host.log(&format!("level {before} -> {} (cpu {cpu}%, ours {own_pct:.0}%, gpu {gpu}%)", state.heat.level));
        }
        self.learn(state, &processes, at);
        self.remedy(state, &processes, at);
        let view = self.describe(state, &processes, at);
        self.show(state, view);
        self.announce(state);
    }

    fn say_again(&self, state: &mut State, change: impl FnOnce(&mut HeatSnapshot)) {
        let view = {
            let mut seen = lock(&self.seen);
            change(&mut seen.view);
            seen.view.clone()
        };
        state.announced = None;
        self.host.changed(&view);
    }

    /// «Resume now»: what this session has paused continues and is not paused
    /// again this episode.
    pub fn resume_session(&self, session_key: &str) {
        let state = &mut *lock(&self.state);
        state.exempt_sessions.insert(session_key.to_string());
        self.resume_where(state, |p| p.job.session_key.as_deref() == Some(session_key));
        self.say_again(state, |view| view.paused.retain(|p| p.session_key.as_deref() != Some(session_key)));
    }

    /// The same for everything that is held.
    pub fn resume_all(&self) {
        let state = &mut *lock(&self.state);
        for p in &state.paused {
            match &p.job.session_key {
                Some(key) => state.exempt_sessions.insert(key.clone()),
                None => state.exempt_jobs.insert(p.job.id.clone()),
            };
        }
        self.resume_where(state, |_| true);
        self.say_again(state, |view| {
            view.paused.clear();
            view.waiting = 0;
        });
    }

    /// The owner's answer after ten minutes: pause what weighs most, or leave it.
    /// False when nobody was asked, or when it cannot be paused.
    pub fn choose(&self, choice: Choice) -> bool {
        let state = &mut *lock(&self.state);
        let Some((_, target)) = state.cause.clone().filter(|_| self.snapshot().stuck_since.is_some()) else { return false };
        if choice == Choice::Pause {
            let candidates = self.weighing();
            let same = |j: &&PausableJob| j.session_key == target.session_key;
            let job = candidates.iter().find(|j| same(j) && j.name == target.name).or_else(|| {
                target.session_key.as_ref()?;
                candidates.iter().find(same)
            });
            let Some(job) = job else { return false };
            if let Some(held) = state.paused.iter_mut().find(|p| p.job.id == job.id) {
                held.chosen = true;
                held.until = held.at + MAX_PAUSE_MS;
            } else if !self.pause(state, job.clone(), self.host.now_ms(), true) {
                return false;
            }
        } else if let Some(key) = target.session_key {
            state.exempt_sessions.insert(key);
        }
        state.answered = true;
        let paused = paused_jobs(state);
        self.say_again(state, |view| {
            view.paused = paused;
            view.stuck_since = None;
        });
        true
    }

    /// Undoes every remedy (shutdown).
    pub fn restore(&self) {
        self.undo(&mut lock(&self.state));
    }
}
