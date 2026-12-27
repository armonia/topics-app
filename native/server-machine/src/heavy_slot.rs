//! `server/services/heavy-slot.ts`: the machine-wide queue of heavy commands,
//! kept in memory. One process of the machine must own it.

use std::collections::HashMap;

use serde_json::Value;

use crate::js::{self, num, object};

/// `HEAVY_SLOT_DEFAULTS.maxSlots`; the server sets [`slots_for`] its cores.
const MAX_SLOTS: usize = 4;
const MEM_FLOOR_GB: f64 = 6.0;
const CRITICAL_MEM_GB: f64 = 1.5;
const CHECK_COST_GB: f64 = 4.0;
const WARMUP_MS: i64 = 90_000;
const CPU_CEILING_PCT: f64 = 85.0;
/// Load is not a percentage: the agents alone keep it above 1 per core with CPU still free.
const LOAD_CEILING_PER_CORE: f64 = 2.0;
const LEASE_TTL_MS: i64 = 90_000;
const MAX_RUN_MS: i64 = 60 * 60_000;
const WAITER_TTL_MS: i64 = 45_000;

#[derive(Clone, Copy, Default)]
pub struct Pressure {
    pub available_mem_gb: Option<f64>,
    pub cpu_pct: Option<f64>,
    pub load_per_core: Option<f64>,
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

impl Entry {
    fn json(&self, seen: &str) -> Value {
        let mut out = object([
            ("id", self.id.as_str().into()),
            ("label", self.label.as_str().into()),
            ("pid", self.pid.map_or(Value::Null, Value::from)),
            ("since", self.since.into()),
            (seen, self.seen.into()),
        ]);
        if let (Value::Object(map), Some(reason), "polled") = (&mut out, &self.reason, seen) {
            map.insert("reason".into(), reason.as_str().into());
        }
        out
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
                let mut out = object([("state", "granted".into()), ("id", id.as_str().into()), ("waitedMs", (*waited_ms).into())]);
                if let (Value::Object(map), Some(reason)) = (&mut out, reason) {
                    map.insert("reason".into(), reason.as_str().into());
                }
                out
            }
            Answer::Waiting { id, position, reason } => {
                object([("state", "waiting".into()), ("id", id.as_str().into()), ("position", (*position).into()), ("reason", reason.as_str().into())])
            }
        }
    }
}

fn admits(held: usize, max: usize, p: Pressure, warming: usize) -> Result<(), String> {
    if held >= max {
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
    held: Vec<Entry>,
    line: Vec<Entry>,
    /// Waiters admitted by someone else's drain, read once by their next poll.
    granted: HashMap<String, (i64, Option<String>)>,
    seq: u64,
    max_slots: usize,
}

/// `heavySlotsFor`: a third of the cores, each heavy command runs on several.
pub fn slots_for(cores: usize) -> usize {
    (cores / 3).max(2)
}

impl<M: Machine> Broker<M> {
    pub fn new(machine: M) -> Self {
        Broker { machine, held: Vec::new(), line: Vec::new(), granted: HashMap::new(), seq: 0, max_slots: MAX_SLOTS }
    }

    pub fn with_max_slots(self, max_slots: usize) -> Self {
        Broker { max_slots, ..self }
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

    /// Admits from the head of the line while the verdict says yes.
    fn drain(&mut self) {
        while !self.line.is_empty() {
            let warming = self.warming();
            if admits(self.held.len(), self.max_slots, self.machine.pressure(), warming).is_err() {
                return;
            }
            let w = self.line.remove(0);
            let t = self.machine.now();
            self.granted.insert(w.id.clone(), (t - w.since, w.reason.clone()));
            let lease = Entry { since: t, seen: t, reason: None, ..w };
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
        let warming = self.warming();
        let head = admits(self.held.len(), self.max_slots, self.machine.pressure(), warming).err();
        // Behind others, what holds the head is the real cause of the wait.
        let ahead = format!("{} ahead in line", position.saturating_sub(1));
        let reason = match (position > 1, head) {
            (false, head) => head.unwrap_or_else(|| "room".into()),
            (true, None) => ahead,
            (true, Some(head)) => format!("{ahead} ({head})"),
        };
        if let Some(waiter) = self.line.iter_mut().find(|x| x.id == id) {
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
            ("waiting", Value::Array(self.line.iter().map(|w| w.json("polled")).collect())),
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

#[cfg(test)]
mod load_tests {
    use super::*;

    struct Loaded(f64);

    impl Machine for Loaded {
        fn now(&self) -> i64 {
            0
        }
        fn pressure(&mut self) -> Pressure {
            Pressure { available_mem_gb: Some(64.0), cpu_pct: Some(10.0), load_per_core: Some(self.0) }
        }
        fn alive(&self, _pid: i64) -> bool {
            true
        }
    }

    /// KANBAN-114, as `services/heavy-slot.ts`.
    #[test]
    fn the_load_has_its_own_ceiling_and_the_wait_says_why() {
        assert!(matches!(Broker::new(Loaded(1.7)).request("tsc", None, None), Answer::Granted { .. }));
        let mut broker = Broker::new(Loaded(2.4));
        assert!(matches!(broker.request("tsc", None, None), Answer::Waiting { reason, .. } if reason == "load high (2.4 per core)"));
        assert!(matches!(broker.request("cargo", None, None), Answer::Waiting { reason, .. } if reason == "1 ahead in line (load high (2.4 per core))"));
        broker.machine.0 = 1.0;
        let first = broker.line[0].id.clone();
        assert!(matches!(broker.request("tsc", None, Some(&first)), Answer::Granted { reason: Some(reason), .. } if reason == "load high (2.4 per core)"));
        assert_eq!(broker.status()["config"]["loadCeilingPerCore"], 2);
    }
}
