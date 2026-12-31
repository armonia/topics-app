//! `createReapedByPid` of `scripts/lib/bridge/reaped-children-cpu.ts`: CPU seconds spent
//! since the previous reading by processes that are gone, keyed by the live pid
//! that reaped them: the reaper is whose work it was.

use std::collections::HashMap;

use indexmap::IndexMap;

#[derive(Debug, Clone, Copy)]
pub struct ReapRow {
    pub pid: i64,
    pub ppid: i64,
    pub cpu_seconds: f64,
}

#[derive(Debug, Clone, Copy)]
struct Seen {
    ppid: i64,
    own: f64,
    children: f64,
}

#[derive(Default)]
pub struct ReapedByPid {
    previous: IndexMap<i64, Seen>,
    /// What a short-lived one had already been listed with, not yet found on a
    /// counter: its parent was read before reaping it.
    owed: Vec<(i64, f64)>,
}

impl ReapedByPid {
    pub fn reset(&mut self) {
        self.previous.clear();
        self.owed.clear();
    }

    pub fn observe(&mut self, rows: &[ReapRow], read: &dyn Fn(i64) -> Option<f64>, gone: &dyn Fn(i64) -> bool) -> HashMap<i64, f64> {
        let now: IndexMap<i64, Seen> =
            rows.iter().filter_map(|r| Some((r.pid, Seen { ppid: r.ppid, own: r.cpu_seconds, children: read(r.pid)? }))).collect();
        // What `ps` listed, including a process that was gone by the time its counters were asked for.
        let listed: HashMap<i64, f64> = rows.iter().map(|r| (r.pid, r.cpu_seconds)).collect();
        let previous = &self.previous;
        // The same process as before: its counters only grow (a recycled pid starts again; an `exec` keeps them).
        let alive = |pid: i64| matches!((now.get(&pid), previous.get(&pid)), (Some(n), Some(p)) if n.own >= p.own && n.children >= p.children);
        // What the vanished ones had already been counted for, billed to their nearest surviving ancestor.
        let mut already: IndexMap<i64, f64> = IndexMap::new();
        for (pid, p) in previous {
            if alive(*pid) {
                continue;
            }
            let mut up = p.ppid;
            for _ in 0..64 {
                match previous.get(&up) {
                    Some(above) if !alive(up) => up = above.ppid,
                    _ => break,
                }
            }
            *already.entry(up).or_default() += p.own.max(listed.get(pid).copied().unwrap_or(0.0)) + p.children;
        }
        // Born in this window and gone before its counters were read: `ps` listed it, its parent collects it too.
        let born_and_gone: Vec<(i64, f64)> = if previous.is_empty() {
            Vec::new()
        } else {
            rows.iter()
                .filter(|r| r.cpu_seconds > 0.0 && !now.contains_key(&r.pid) && !previous.contains_key(&r.pid) && gone(r.pid))
                .map(|r| (r.ppid, r.cpu_seconds))
                .collect()
        };
        let mut out: HashMap<i64, f64> = HashMap::new();
        for (pid, n) in &now {
            if let Some(p) = previous.get(pid).filter(|p| alive(*pid) && n.children > p.children) {
                out.insert(*pid, n.children - p.children);
            }
        }
        // An orphan is reaped by an adopter (a subreaper, or init) with its whole lifetime: what the
        // nearest ancestor did not collect is taken off the ones above it, up to pid 1.
        // Takes `counted` off what was collected from `from` upwards, and answers what was not there to take.
        let mut take_off = |from: i64, counted: f64| -> f64 {
            let mut left = counted;
            let mut pid = Some(from);
            for _ in 0..64 {
                let Some(at) = pid.filter(|_| left > 0.0) else { break };
                let got = out.get(&at).copied().unwrap_or(0.0);
                let taken = got.min(left);
                left -= taken;
                if got > taken {
                    out.insert(at, got - taken);
                } else {
                    out.remove(&at);
                }
                pid = (at != 1).then(|| now.get(&at).map(|n| n.ppid).filter(|p| *p != 0).unwrap_or(1));
            }
            left
        };
        for (from, counted) in &already {
            take_off(*from, *counted);
        }
        for (from, counted) in &self.owed {
            take_off(*from, *counted);
        }
        // Carried one window only.
        self.owed = born_and_gone
            .into_iter()
            .filter_map(|(from, counted)| {
                let left = take_off(from, counted);
                (left > 0.0).then_some((from, left))
            })
            .collect();
        self.previous = now;
        out
    }
}
