//! `server/services/heavy-slot.ts`: the machine-wide queue of heavy commands,
//! kept in memory. One process of the machine must own it.

use std::collections::HashMap;

use serde_json::Value;

use crate::js::{self, num, object};

const MEM_FLOOR_GB: f64 = 6.0;
const CRITICAL_MEM_GB: f64 = 1.5;
const CHECK_COST_GB: f64 = 4.0;
const WARMUP_MS: i64 = 90_000;
const CPU_CEILING_PCT: f64 = 85.0;
/// Load is not a percentage: it counts every runnable process.
const LOAD_CEILING_PER_CORE: f64 = 2.0;
const LEASE_TTL_MS: i64 = 90_000;
const MAX_RUN_MS: i64 = 60 * 60_000;
const WAITER_TTL_MS: i64 = 45_000;

#[derive(Clone, Copy, Default)]
pub struct Pressure {
    pub available_mem_gb: Option<f64>,
    pub cpu_pct: Option<f64>,
    /// 1-minute load divided by the cores.
    pub load_per_core: Option<f64>,
}

/// `heavySlotsFor`: a third of the cores, each heavy command runs on several of them.
pub fn slots_for(cores: usize) -> usize {
    (cores.max(1) / 3).max(2)
}

/// What the broker asks of the machine; a test gives its own.
pub trait Machine: Send {
    fn now(&self) -> i64;
    fn pressure(&mut self) -> Pressure;
    fn alive(&self, pid: i64) -> bool;
}

struct Entry {
    id: String,
    label: String,
    pid: Option<i64>,
    since: i64,
    /// `renewed` of a lease, `polled` of a waiter.
    seen: i64,
    /// What a waiter was last told holds it.
    reason: Option<String>,
}

fn with_reason(mut answer: Value, reason: Option<&str>) -> Value {
    if let (Some(fields), Some(reason)) = (answer.as_object_mut(), reason) {
        fields.insert("reason".into(), reason.into());
    }
    answer
}

impl Entry {
    fn json(&self, seen: &str) -> Value {
        object([
            ("id", self.id.as_str().into()),
            ("label", self.label.as_str().into()),
            ("pid", self.pid.map_or(Value::Null, Value::from)),
            ("since", self.since.into()),
            (seen, self.seen.into()),
        ])
    }
}

#[derive(Debug, PartialEq)]
pub enum Answer {
    Granted { id: String, waited_ms: i64, reason: Option<String> },
    Waiting { id: String, position: usize, reason: String },
}

impl Answer {
    pub fn json(&self) -> Value {
        match self {
            Answer::Granted { id, waited_ms, reason } => {
                with_reason(object([("state", "granted".into()), ("id", id.as_str().into()), ("waitedMs", (*waited_ms).into())]), reason.as_deref())
            }
            Answer::Waiting { id, position, reason } => {
                object([("state", "waiting".into()), ("id", id.as_str().into()), ("position", (*position).into()), ("reason", reason.as_str().into())])
            }
        }
    }
}

fn admits(max_slots: usize, held: usize, p: Pressure, warming: usize) -> Result<(), String> {
    if held >= max_slots {
        return Err(format!("{held} heavy commands already running"));
    }
    if let Some(mem) = p.available_mem_gb.filter(|m| *m < CRITICAL_MEM_GB) {
        return Err(format!("memory critical ({} GB available)", js::fixed1(mem)));
    }
    if let Some(cpu) = p.cpu_pct.filter(|c| *c > CPU_CEILING_PCT) {
        return Err(format!("cpu busy ({}%)", js::text(js::round(cpu))));
    }
    // A queue of processes does not show in the CPU percentage, which stops at 100: the load does.
    if let Some(load) = p.load_per_core.filter(|l| *l > LOAD_CEILING_PER_CORE) {
        return Err(format!("load high ({} per core)", js::fixed1(load)));
    }
    if held == 0 {
        return Ok(());
    }
    if let Some(mem) = p.available_mem_gb.filter(|m| *m < MEM_FLOOR_GB) {
        return Err(format!("memory low ({} GB available)", js::fixed1(mem)));
    }
    if let Some(mem) = p.available_mem_gb.filter(|m| m - CHECK_COST_GB * ((warming + 1) as f64) < CRITICAL_MEM_GB) {
        return Err(format!("memory for {held} checks already taken ({} GB available)", js::fixed1(mem)));
    }
    Ok(())
}

fn base36(mut n: u64) -> String {
    let mut out = Vec::new();
    loop {
        out.push(char::from_digit((n % 36) as u32, 36).unwrap_or('0'));
        n /= 36;
        if n == 0 {
            break;
        }
    }
    out.iter().rev().collect()
}

pub struct Broker<M: Machine> {
    machine: M,
    max_slots: usize,
    held: Vec<Entry>,
    line: Vec<Entry>,
    /// Waiters admitted by someone else's drain, read once by their next poll.
    granted: HashMap<String, (i64, Option<String>)>,
    seq: u64,
}

impl<M: Machine> Broker<M> {
    pub fn new(machine: M, max_slots: usize) -> Self {
        Broker { machine, max_slots, held: Vec::new(), line: Vec::new(), granted: HashMap::new(), seq: 0 }
    }

    fn warming(&self) -> usize {
        let t = self.machine.now();
        self.held.iter().filter(|l| t - l.since < WARMUP_MS).count()
    }

    fn reap(&mut self) {
        let t = self.machine.now();
        let machine = &self.machine;
        self.held.retain(|l| {
            let dead = l.pid.is_some_and(|p| !machine.alive(p));
            let lapsed = l.pid.is_none() && t - l.seen > LEASE_TTL_MS;
            !(dead || lapsed || t - l.since > MAX_RUN_MS)
        });
        self.line.retain(|w| !(w.pid.is_some_and(|p| !machine.alive(p)) || t - w.seen > WAITER_TTL_MS));
    }

    /// Whether the first of the line may start, or what holds it.
    fn head(&mut self) -> Result<(), String> {
        let warming = self.warming();
        admits(self.max_slots, self.held.len(), self.machine.pressure(), warming)
    }

    /// Admits from the head of the line while the verdict says yes.
    fn drain(&mut self) {
        while !self.line.is_empty() {
            if self.head().is_err() {
                return;
            }
            let mut w = self.line.remove(0);
            let t = self.machine.now();
            self.granted.insert(w.id.clone(), (t - w.since, w.reason.take()));
            let lease = Entry { since: t, seen: t, ..w };
            // A `Map.set` on a key already there keeps its place.
            match self.held.iter_mut().find(|l| l.id == lease.id) {
                Some(old) => *old = lease,
                None => self.held.push(lease),
            }
        }
    }

    pub fn request(&mut self, label: &str, pid: Option<i64>, id: Option<&str>) -> Answer {
        self.reap();
        let t = self.machine.now();
        if let Some(id) = id {
            if let Some((waited_ms, reason)) = self.granted.remove(id) {
                if let Some(l) = self.held.iter_mut().find(|l| l.id == id) {
                    l.seen = t;
                }
                return Answer::Granted { id: id.to_owned(), waited_ms, reason };
            }
            if let Some(l) = self.held.iter_mut().find(|l| l.id == id) {
                l.seen = t;
                return Answer::Granted { id: id.to_owned(), waited_ms: 0, reason: None };
            }
        }
        let found = id.and_then(|id| self.line.iter().position(|x| x.id == id));
        let id = match found {
            Some(at) => {
                self.line[at].seen = t;
                self.line[at].id.clone()
            }
            None => {
                let id = match id {
                    Some(id) => id.to_owned(),
                    None => {
                        self.seq += 1;
                        format!("h{}{}", base36(t.max(0) as u64), base36(self.seq - 1))
                    }
                };
                self.line.push(Entry { id: id.clone(), label: label.to_owned(), pid, since: t, seen: t, reason: None });
                id
            }
        };
        self.drain();
        if let Some((waited_ms, reason)) = self.granted.remove(&id) {
            return Answer::Granted { id, waited_ms, reason };
        }
        let position = self.line.iter().position(|x| x.id == id).map_or(0, |p| p + 1);
        let ahead = || format!("{} ahead in line", position.saturating_sub(1));
        // Behind others, what holds the head is the real cause of the wait.
        let reason = match (position > 1, self.head()) {
            (false, head) => head.err().unwrap_or_else(|| "room".into()),
            (true, Ok(())) => ahead(),
            (true, Err(why)) => format!("{} ({why})", ahead()),
        };
        if let Some(waiter) = self.line.iter_mut().find(|w| w.id == id) {
            waiter.reason = Some(reason.clone());
        }
        Answer::Waiting { id, position, reason }
    }

    pub fn renew(&mut self, id: &str) -> bool {
        let t = self.machine.now();
        match self.held.iter_mut().find(|l| l.id == id) {
            Some(l) => {
                l.seen = t;
                true
            }
            None => false,
        }
    }

    /// Frees a lease or leaves the line.
    pub fn release(&mut self, id: &str) -> bool {
        self.granted.remove(id);
        let waiting = self.line.iter().position(|x| x.id == id);
        if let Some(at) = waiting {
            self.line.remove(at);
        }
        let before = self.held.len();
        self.held.retain(|l| l.id != id);
        let had = self.held.len() != before;
        self.reap();
        self.drain();
        had || waiting.is_some()
    }

    pub fn status(&mut self) -> Value {
        self.reap();
        object([
            ("held", Value::Array(self.held.iter().map(|l| l.json("renewed")).collect())),
            ("waiting", Value::Array(self.line.iter().map(|w| with_reason(w.json("polled"), w.reason.as_deref())).collect())),
            ("config", object([
                ("maxSlots", self.max_slots.into()),
                ("memFloorGB", num(MEM_FLOOR_GB)),
                ("criticalMemGB", num(CRITICAL_MEM_GB)),
                ("checkCostGB", num(CHECK_COST_GB)),
                ("warmupMs", WARMUP_MS.into()),
                ("cpuCeilingPct", num(CPU_CEILING_PCT)),
                ("loadCeilingPerCore", num(LOAD_CEILING_PER_CORE)),
                ("leaseTtlMs", LEASE_TTL_MS.into()),
                ("maxRunMs", MAX_RUN_MS.into()),
                ("waiterTtlMs", WAITER_TTL_MS.into()),
            ])),
        ])
    }
}
