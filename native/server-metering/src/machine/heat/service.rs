//! What is kept from one beat to the next: who is slowed, who is held stopped.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;

use super::super::util::lock;
use super::jobs::{self, HeatKind, HeatProcess, PausableJob};
use super::ladder::{self, HeatSample, LadderState};

/// Shorter runs teach nothing about when the next one ends.
const MIN_RECORDED_MS: i64 = 30_000;
const ON_CPU_PCT: f64 = 20.0;

/// The readings and the levers of the running server.
pub trait HeatHost: Send + Sync {
    fn now_ms(&self) -> i64;
    /// The switch in the settings; off, every remedy is undone and nothing is read.
    fn enabled(&self) -> bool;
    fn sample(&self) -> HeatSample;
    /// Agent-owned processes, from the fleet's last table.
    fn processes(&self) -> Vec<HeatProcess>;
    fn cores(&self) -> f64;
    /// Moves one process to the efficiency cores, or back.
    fn efficiency(&self, pid: i64, on: bool);
    /// Commands that survive a pause.
    fn pausable(&self) -> Vec<PausableJob>;
    /// False: gone before it could be stopped.
    fn pause(&self, job: &PausableJob) -> bool;
    fn resume(&self, job: &PausableJob);
    /// Past durations of a job: the only honest source of an end time.
    fn durations(&self, key: &str) -> Vec<i64>;
    fn record_duration(&self, key: &str, ms: i64);
    fn changed(&self, _snapshot: &HeatSnapshot) {}
    fn log(&self, _line: &str) {}
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HeatJobRef {
    pub name: String,
    pub kind: Option<&'static str>,
    pub project: Option<String>,
    pub session_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PausedJob {
    pub name: String,
    pub project: Option<String>,
    pub session_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HeatSnapshot {
    pub level: u8,
    pub since: Option<i64>,
    pub cause: Option<HeatJobRef>,
    pub resume_at: Option<i64>,
    pub paused: Vec<PausedJob>,
    pub stuck_since: Option<i64>,
    pub machine: &'static str,
}

impl HeatSnapshot {
    pub fn calm(machine: &'static str) -> Self {
        HeatSnapshot { level: 0, since: None, cause: None, resume_at: None, paused: Vec::new(), stuck_since: None, machine }
    }
}

fn median(mut list: Vec<i64>) -> Option<i64> {
    list.sort_unstable();
    list.get(list.len() / 2).copied()
}

fn key_of(p: &HeatProcess) -> String {
    format!("{}|{}", p.root.as_deref().unwrap_or(""), p.name)
}

#[derive(Default)]
struct Memory {
    ladder: LadderState,
    average: ladder::Average,
    own_share: ladder::OwnShare,
    /// pid and name, so a recycled pid is not taken for the one that was moved.
    demoted: HashMap<i64, String>,
    /// Held stopped, with since when.
    paused: BTreeMap<String, (PausableJob, i64)>,
    exempt_jobs: HashSet<String>,
    exempt_sessions: HashSet<String>,
    /// Paused by the owner's choice: stays paused until the computer is calm.
    chosen: HashSet<String>,
    /// The owner answered this episode: not asked again.
    answered: bool,
    timed: HashMap<i64, (String, i64)>,
    cause: Option<(i64, HeatJobRef)>,
    announced: String,
}

pub struct MachineHeat {
    host: Arc<dyn HeatHost>,
    machine: &'static str,
    memory: Mutex<Memory>,
    /// Read without waiting for a beat in flight.
    view: Mutex<HeatSnapshot>,
    level: AtomicU8,
}

fn paused_view(memory: &Memory) -> Vec<PausedJob> {
    memory.paused.values().map(|(j, _)| PausedJob { name: j.name.clone(), project: j.project.clone(), session_key: j.session_key.clone() }).collect()
}

impl MachineHeat {
    pub fn new(host: Arc<dyn HeatHost>, machine: &'static str) -> Self {
        MachineHeat { host, machine, memory: Mutex::default(), view: Mutex::new(HeatSnapshot::calm(machine)), level: AtomicU8::new(0) }
    }

    pub fn snapshot(&self) -> HeatSnapshot {
        lock(&self.view).clone()
    }

    pub fn level(&self) -> u8 {
        self.level.load(Ordering::Relaxed)
    }

    fn resume(&self, memory: &mut Memory, id: &str) {
        let Some((job, _)) = memory.paused.remove(id) else { return };
        memory.chosen.remove(id);
        self.host.resume(&job);
        self.host.log(&format!("resumed {}", job.name));
    }

    /// Times every heavy process, so the next run of the same job has an estimate.
    fn learn(&self, memory: &mut Memory, processes: &[HeatProcess], at: i64) {
        let alive: HashMap<i64, &HeatProcess> = processes.iter().map(|p| (p.pid, p)).collect();
        memory.timed.retain(|pid, (key, since)| {
            let same = alive.get(pid).is_some_and(|p| key_of(p) == *key);
            if !same && at - *since >= MIN_RECORDED_MS {
                self.host.record_duration(key, at - *since);
            }
            same
        });
        for p in processes.iter().filter(|p| p.kind != HeatKind::Other || p.cpu_pct >= ON_CPU_PCT) {
            memory.timed.entry(p.pid).or_insert_with(|| (key_of(p), at));
        }
    }

    fn pause_one(&self, memory: &mut Memory, at: i64) {
        let mut candidates: Vec<PausableJob> = self
            .host
            .pausable()
            .into_iter()
            .filter(|j| !memory.paused.contains_key(&j.id) && !memory.exempt_jobs.contains(&j.id))
            .filter(|j| !j.session_key.as_ref().is_some_and(|s| memory.exempt_sessions.contains(s)))
            .collect();
        candidates.sort_by(|a, b| b.hobby.cmp(&a.hobby).then(b.cpu_pct.total_cmp(&a.cpu_pct)));
        let Some(job) = candidates.into_iter().next() else { return };
        if self.host.pause(&job) {
            self.host.log(&format!("paused {} for load", job.name));
            memory.paused.insert(job.id.clone(), (job, at));
        }
    }

    fn forget_episode(&self, memory: &mut Memory) {
        for (pid, _) in memory.demoted.drain() {
            self.host.efficiency(pid, false);
        }
        memory.exempt_jobs.clear();
        memory.exempt_sessions.clear();
        memory.answered = false;
    }

    fn remedy(&self, memory: &mut Memory, processes: &[HeatProcess], at: i64) {
        let alive: HashSet<i64> = processes.iter().map(|p| p.pid).collect();
        memory.demoted.retain(|pid, _| {
            let here = alive.contains(pid);
            if !here {
                // Still alive under another owner it gets its speed back; gone, only the record goes.
                self.host.efficiency(*pid, false);
            }
            here
        });
        let level = memory.ladder.level;
        if level >= 1 {
            for p in processes.iter().filter(|p| p.kind == HeatKind::Compile) {
                if memory.demoted.get(&p.pid) != Some(&p.name) {
                    self.host.efficiency(p.pid, true);
                    memory.demoted.insert(p.pid, p.name.clone());
                }
            }
        } else {
            self.forget_episode(memory);
            for id in memory.chosen.clone() {
                self.resume(memory, &id);
            }
        }
        let overdue: Vec<String> = memory.paused.iter().filter(|(_, (_, since))| at - since >= ladder::MAX_PAUSE_MS).map(|(id, _)| id.clone()).collect();
        for id in overdue {
            memory.exempt_jobs.insert(id.clone());
            self.resume(memory, &id);
        }
        if level >= 4 {
            if memory.ladder.hot_since.is_some() {
                self.pause_one(memory, at);
            }
            return;
        }
        // Back a few at a time, never all in the same second.
        let back: Vec<String> = memory.paused.keys().filter(|id| !memory.chosen.contains(*id)).take(ladder::RESUME_PER_TICK).cloned().collect();
        for id in back {
            // Had its pause: stepping down again must not be the start of the next one.
            if level > 0 {
                memory.exempt_jobs.insert(id.clone());
            }
            self.resume(memory, &id);
        }
    }

    fn describe(&self, memory: &mut Memory, processes: &[HeatProcess], at: i64) -> HeatSnapshot {
        let state = memory.ladder;
        if state.level == 0 {
            memory.cause = None;
            return HeatSnapshot::calm(self.machine);
        }
        let heaviest = processes.iter().max_by(|a, b| a.cpu_pct.total_cmp(&b.cpu_pct));
        let top = heaviest.map_or(0.0, |p| p.cpu_pct);
        // The named cause stays while it is close to the heaviest: the line must not change job every reading.
        let held = memory.cause.as_ref().and_then(|(pid, _)| processes.iter().find(|p| p.pid == *pid && p.cpu_pct >= ON_CPU_PCT && p.cpu_pct * 1.5 >= top));
        let chosen = held.or_else(|| heaviest.filter(|p| p.cpu_pct >= ON_CPU_PCT));
        memory.cause = chosen.map(|p| {
            let project = p.root.as_deref().and_then(|r| r.rsplit('/').next()).filter(|n| !n.is_empty()).map(str::to_string);
            (p.pid, HeatJobRef { name: p.name.clone(), kind: jobs::cause_kind(&p.name, p.kind), project, session_key: p.session_key.clone() })
        });
        // Past its usual length the estimate is wrong: say nothing rather than a stale time.
        let resume_at = chosen
            .and_then(|p| memory.timed.get(&p.pid))
            .and_then(|(key, since)| median(self.host.durations(key)).map(|usual| since + usual))
            .filter(|end| *end > at);
        let stuck = !memory.answered && state.level >= 2 && state.hot_since.is_some() && state.since.is_some_and(|since| at - since >= ladder::STUCK_AFTER_MS);
        HeatSnapshot {
            level: state.level,
            since: state.since,
            cause: memory.cause.as_ref().map(|(_, r)| r.clone()),
            resume_at,
            paused: paused_view(memory),
            stuck_since: state.since.filter(|_| stuck).map(|since| since + ladder::STUCK_AFTER_MS),
            machine: self.machine,
        }
    }

    /// Publishes a view; only the minute of the estimate counts as a change.
    fn publish(&self, memory: &mut Memory, view: HeatSnapshot) {
        self.level.store(memory.ladder.level, Ordering::Relaxed);
        *lock(&self.view) = view.clone();
        let mut rounded = view.clone();
        rounded.resume_at = rounded.resume_at.map(|at| (at + 30_000) / 60_000);
        let key = serde_json::to_string(&rounded).unwrap_or_default();
        if key != memory.announced {
            memory.announced = key;
            self.host.changed(&view);
        }
    }

    fn undo(&self, memory: &mut Memory) {
        for id in memory.paused.keys().cloned().collect::<Vec<_>>() {
            self.resume(memory, &id);
        }
        self.forget_episode(memory);
        memory.average.clear();
        memory.own_share.clear();
        memory.ladder = LadderState::default();
        memory.cause = None;
    }

    /// Undoes every remedy (shutdown).
    pub fn restore(&self) {
        let mut memory = lock(&self.memory);
        self.undo(&mut memory);
        self.level.store(0, Ordering::Relaxed);
        *lock(&self.view) = HeatSnapshot::calm(self.machine);
    }

    /// One beat. Blocking; a second one waits for the first.
    pub fn tick(&self) {
        let mut memory = lock(&self.memory);
        if !self.host.enabled() {
            if memory.ladder.level != 0 || !memory.paused.is_empty() || !memory.demoted.is_empty() {
                self.undo(&mut memory);
                self.publish(&mut memory, HeatSnapshot::calm(self.machine));
            }
            return;
        }
        let sample: HeatSample = self.host.sample();
        let processes = self.host.processes();
        let at = self.host.now_ms();
        // What is held stopped reads zero: it still counts as ours.
        let ours = processes.iter().map(|p| p.cpu_pct).sum::<f64>() + memory.paused.values().map(|(j, _)| j.cpu_pct).sum::<f64>();
        let (mean, own) = memory.average.add(sample, ours / self.host.cores().max(1.0), at);
        let ours_matter = memory.own_share.judge(own, at) || sample.memory_pressure;
        let before = memory.ladder.level;
        memory.ladder = ladder::step(memory.ladder, ladder::judge(&mean), at, if ours_matter { 4 } else { 1 });
        if memory.ladder.level != before {
            let level = memory.ladder.level;
            let shown = |v: Option<f64>| v.map_or("?".to_string(), |v| v.to_string());
            self.host.log(&format!("level {before} -> {level} (cpu {}%, ours {}%, gpu {}%)", shown(sample.cpu_pct), own.round(), shown(sample.gpu_pct)));
        }
        self.learn(&mut memory, &processes, at);
        self.remedy(&mut memory, &processes, at);
        let view = self.describe(&mut memory, &processes, at);
        self.publish(&mut memory, view);
    }

    /// «Resume now»: what this session has paused continues and is not paused again this episode.
    pub fn resume_session(&self, session_key: &str) {
        let mut memory = lock(&self.memory);
        memory.exempt_sessions.insert(session_key.to_string());
        let held: Vec<String> = memory.paused.iter().filter(|(_, (j, _))| j.session_key.as_deref() == Some(session_key)).map(|(id, _)| id.clone()).collect();
        for id in held {
            self.resume(&mut memory, &id);
        }
        let mut view = self.snapshot();
        view.paused.retain(|p| p.session_key.as_deref() != Some(session_key));
        memory.announced.clear();
        self.publish(&mut memory, view);
    }

    /// The owner's answer after ten minutes. False when it cannot be paused.
    pub fn choose(&self, pause: bool) -> bool {
        let mut memory = lock(&self.memory);
        let mut view = self.snapshot();
        // Only an answer to the question: before it is asked, the same words are just words.
        let Some((_, target)) = memory.cause.clone().filter(|_| view.stuck_since.is_some()) else { return false };
        if pause {
            let candidates = self.host.pausable();
            let job = candidates
                .iter()
                .find(|j| j.session_key == target.session_key && j.name == target.name)
                .or_else(|| target.session_key.as_ref().and_then(|s| candidates.iter().find(|j| j.session_key.as_ref() == Some(s))));
            let Some(job) = job.cloned() else { return false };
            let id = job.id.clone();
            if !memory.paused.contains_key(&id) {
                if !self.host.pause(&job) {
                    return false;
                }
                self.host.log(&format!("paused {} by the owner's choice", job.name));
                memory.paused.insert(id.clone(), (job, self.host.now_ms()));
            }
            memory.chosen.insert(id);
            view.paused = paused_view(&memory);
        } else if let Some(session) = target.session_key {
            memory.exempt_sessions.insert(session);
        }
        memory.answered = true;
        view.stuck_since = None;
        memory.announced.clear();
        self.publish(&mut memory, view);
        true
    }
}
