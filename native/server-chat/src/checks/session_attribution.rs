//! `server/lib/session-attribution.ts`: whose each process of the table is.
//! Every process lands in exactly one place: a session, a shared root split in
//! equal slices, or the unattributed remainder.

use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttrRow {
    pub pid: i64,
    pub ppid: i64,
    #[serde(rename = "memKB")]
    pub mem_kb: f64,
    #[serde(default)]
    pub cpu: Option<f64>,
    pub command: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AttrRoot {
    pub id: String,
    pub pid: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AttrHead {
    pub unit: String,
    pub pid: i64,
}

pub struct AttributionInput<'a> {
    pub rows: &'a [AttrRow],
    pub roots: &'a [AttrRoot],
    /// More specific heads first: a pid registered twice keeps the first unit.
    pub heads: &'a [AttrHead],
    pub unowned: &'a [i64],
    pub units: &'a [String],
    /// The kernel's "responsible process", where reparenting broke the chain.
    pub responsible_of: &'a dyn Fn(i64) -> Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProcLoad {
    pub name: String,
    pub count: u32,
    #[serde(rename = "memKB")]
    pub mem_kb: f64,
    pub cpu: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ShareLoad {
    pub root: String,
    #[serde(rename = "totalKB")]
    pub total_kb: f64,
    pub of: usize,
    pub kb: f64,
    pub cpu: Option<f64>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnitLoad {
    pub unit: String,
    #[serde(rename = "ownKB")]
    pub own_kb: f64,
    pub own_cpu: Option<f64>,
    pub own_processes: usize,
    pub own_pids: Vec<i64>,
    pub procs: Vec<ProcLoad>,
    pub shares: Vec<ShareLoad>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Loose {
    pub kb: f64,
    pub cpu: Option<f64>,
    pub processes: usize,
}

#[derive(Debug, Clone)]
pub struct Attribution {
    pub units: IndexMap<String, UnitLoad>,
    pub unattributed: Loose,
    pub billed_kb: f64,
    pub scanned_kb: f64,
    /// Who each scanned pid was given to; a pid absent from the map is not Topics'.
    pub owners: IndexMap<i64, Owner>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Owner {
    /// `head` is the registered pid the process hangs from: which command or sub-agent inside the unit.
    Unit { unit: String, head: i64 },
    Root(String),
    Unowned,
}

const MAX_CHAIN: usize = 64;

/// The program a command line runs, for the detail rows.
pub fn program_of(command: &str) -> String {
    let c = command.trim();
    // `.app/Contents/MacOS/<name>` up to the first ` -` option or the end.
    let mut from = 0;
    while let Some(found) = c[from..].find(".app/Contents/MacOS/") {
        let start = from + found + ".app/Contents/MacOS/".len();
        let rest = &c[start..];
        let mut cut = None;
        for (i, ch) in rest.char_indices() {
            if ch.is_whitespace() && rest[i..].trim_start().starts_with('-') {
                cut = Some(i);
                break;
            }
            if ch == '/' {
                break;
            }
        }
        let name = match cut {
            Some(i) => Some(&rest[..i]),
            None => (!rest.contains('/')).then_some(rest),
        };
        if let Some(name) = name.filter(|n| !n.is_empty()) {
            return name.to_string();
        }
        from = from + found + 1;
    }
    let first = c.split_whitespace().next().unwrap_or(c);
    match first.rsplit('/').next().filter(|s| !s.is_empty()) {
        Some(base) => base.to_string(),
        None => first.to_string(),
    }
}

pub(crate) fn add_cpu(acc: Option<f64>, v: Option<f64>) -> Option<f64> {
    match v {
        None => acc,
        Some(v) => Some(acc.unwrap_or(0.0) + v),
    }
}

#[derive(Default)]
struct Bucket {
    kb: f64,
    cpu: Option<f64>,
    processes: usize,
    groups: IndexMap<String, ProcLoad>,
    pids: Vec<i64>,
}

impl Bucket {
    fn take(&mut self, r: &AttrRow) {
        self.kb += r.mem_kb;
        self.pids.push(r.pid);
        self.cpu = add_cpu(self.cpu, r.cpu);
        self.processes += 1;
        let name = program_of(&r.command);
        let group = self.groups.entry(name.clone()).or_insert(ProcLoad { name, count: 0, mem_kb: 0.0, cpu: None });
        group.count += 1;
        group.mem_kb += r.mem_kb;
        group.cpu = add_cpu(group.cpu, r.cpu);
    }
}

pub fn attribute_processes(input: &AttributionInput) -> Attribution {
    let by_pid: HashMap<i64, &AttrRow> = input.rows.iter().map(|r| (r.pid, r)).collect();
    let mut head_by_pid: HashMap<i64, &str> = HashMap::new();
    for h in input.heads {
        head_by_pid.entry(h.pid).or_insert(&h.unit);
    }
    let mut root_by_pid: HashMap<i64, &str> = HashMap::new();
    for r in input.roots {
        root_by_pid.entry(r.pid).or_insert(&r.id);
    }
    let unowned: HashSet<i64> = input.unowned.iter().copied().collect();

    let parent_of = |pid: i64| -> Option<i64> {
        if let Some(row) = by_pid.get(&pid).filter(|r| r.ppid > 1) {
            return Some(row.ppid);
        }
        (input.responsible_of)(pid).filter(|r| *r > 1 && *r != pid)
    };
    let owner_of = |pid: i64| -> Option<Owner> {
        let mut seen = HashSet::new();
        let mut cur = Some(pid);
        for _ in 0..MAX_CHAIN {
            let at = cur.filter(|c| seen.insert(*c))?;
            if let Some(unit) = head_by_pid.get(&at) {
                return Some(Owner::Unit { unit: unit.to_string(), head: at });
            }
            if unowned.contains(&at) {
                return Some(Owner::Unowned);
            }
            if let Some(root) = root_by_pid.get(&at) {
                return Some(Owner::Root(root.to_string()));
            }
            cur = parent_of(at);
        }
        None
    };
    let root_above = |pid: i64| -> Option<String> {
        let mut seen = HashSet::new();
        let mut cur = Some(pid);
        for _ in 0..MAX_CHAIN {
            let at = cur.filter(|c| seen.insert(*c))?;
            if let Some(root) = root_by_pid.get(&at) {
                return Some(root.to_string());
            }
            cur = parent_of(at);
        }
        None
    };

    let mut own: IndexMap<String, Bucket> = IndexMap::new();
    let mut root_buckets: IndexMap<String, Bucket> = IndexMap::new();
    let mut loose = Bucket::default();
    let mut scanned_kb = 0.0;
    let mut owners: IndexMap<i64, Owner> = IndexMap::new();
    for r in input.rows {
        let Some(owner) = owner_of(r.pid) else { continue };
        owners.insert(r.pid, owner.clone());
        scanned_kb += r.mem_kb;
        match owner {
            Owner::Unit { unit, .. } => own.entry(unit).or_default().take(r),
            Owner::Root(id) => root_buckets.entry(id).or_default().take(r),
            Owner::Unowned => loose.take(r),
        }
    }

    let mut users: IndexMap<String, Vec<String>> = IndexMap::new();
    for h in input.heads {
        let Some(root) = root_above(h.pid) else { continue };
        let list = users.entry(root).or_default();
        if !list.contains(&h.unit) {
            list.push(h.unit.clone());
        }
    }
    let users_of = |root: &str| -> Vec<String> {
        if root == "server" {
            return input.units.to_vec();
        }
        users.get(root).map(|l| l.iter().filter(|u| input.units.contains(u)).cloned().collect()).unwrap_or_default()
    };

    fn unit_of<'a>(units: &'a mut IndexMap<String, UnitLoad>, key: &str) -> &'a mut UnitLoad {
        units.entry(key.to_string()).or_insert_with(|| UnitLoad { unit: key.to_string(), ..Default::default() })
    }
    let mut units: IndexMap<String, UnitLoad> = IndexMap::new();
    for key in input.units {
        unit_of(&mut units, key);
    }
    for (key, bucket) in own {
        let unit = unit_of(&mut units, &key);
        unit.own_kb = bucket.kb;
        unit.own_cpu = bucket.cpu;
        unit.own_processes = bucket.processes;
        unit.own_pids = bucket.pids;
        unit.procs = bucket.groups.into_values().collect();
        unit.procs.sort_by(|a, b| b.mem_kb.total_cmp(&a.mem_kb));
    }

    let mut unattributed = Loose { kb: loose.kb, cpu: loose.cpu, processes: loose.processes };
    for (root, bucket) in root_buckets {
        let who = users_of(&root);
        if who.is_empty() {
            unattributed.kb += bucket.kb;
            unattributed.cpu = add_cpu(unattributed.cpu, bucket.cpu);
            unattributed.processes += bucket.processes;
            continue;
        }
        let of = who.len();
        for key in &who {
            unit_of(&mut units, key).shares.push(ShareLoad {
                root: root.clone(),
                total_kb: bucket.kb,
                of,
                kb: bucket.kb / of as f64,
                cpu: bucket.cpu.map(|c| c / of as f64),
            });
        }
    }
    let billed_kb = units.values().fold(0.0, |sum, u| sum + u.own_kb + u.shares.iter().fold(0.0, |s, x| s + x.kb));
    Attribution { units, unattributed, billed_kb, scanned_kb, owners }
}

/// A job another machine runs for a project of this one.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteJob {
    pub what: String,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub repo: Option<String>,
    #[serde(default)]
    pub who: Option<String>,
    #[serde(default)]
    pub since: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct JobOwnerCandidate {
    pub key: String,
    #[serde(default)]
    pub board: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
}

fn project_name_key(s: &str) -> String {
    s.to_lowercase().chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit()).collect()
}

/// A job that names its repository is placed by it and by nothing else.
pub fn job_owners<'a>(sessions: &[JobOwnerCandidate], board_of: &'a dyn Fn(&str) -> String) -> impl Fn(&RemoteJob) -> Vec<String> + 'a {
    let mut by_board: HashMap<String, Vec<String>> = HashMap::new();
    let mut by_name: HashMap<String, Vec<String>> = HashMap::new();
    for s in sessions {
        if let Some(board) = s.board.as_ref().filter(|b| !b.is_empty()) {
            by_board.entry(board.clone()).or_default().push(s.key.clone());
        }
        if let Some(name) = s.name.as_ref().filter(|n| !n.is_empty()) {
            by_name.entry(project_name_key(name)).or_default().push(s.key.clone());
        }
    }
    move |job| {
        if let Some(repo) = job.repo.as_ref().filter(|r| !r.is_empty()) {
            return by_board.get(&board_of(repo.trim_end_matches(['\\', '/']))).cloned().unwrap_or_default();
        }
        match job.project.as_ref().filter(|p| !p.is_empty()) {
            Some(project) => by_name.get(&project_name_key(project)).cloned().unwrap_or_default(),
            None => Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSlice {
    pub job: RemoteJob,
    pub of: usize,
    #[serde(rename = "memMB")]
    pub mem_mb: Option<f64>,
    pub cpu_pct: Option<f64>,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
pub struct RemoteLoad {
    #[serde(rename = "memMB", default)]
    pub mem_mb: Option<f64>,
    #[serde(rename = "cpuPct", default)]
    pub cpu_pct: Option<f64>,
}

pub fn attach_remote_jobs(jobs: &[RemoteJob], load: RemoteLoad, owners_of: &dyn Fn(&RemoteJob) -> Vec<String>) -> (IndexMap<String, Vec<RemoteSlice>>, Vec<RemoteJob>) {
    let mut by_session: IndexMap<String, Vec<RemoteSlice>> = IndexMap::new();
    let mut unmatched = Vec::new();
    let n = jobs.len().max(1) as f64;
    for job in jobs {
        let keys = owners_of(job);
        if keys.is_empty() {
            unmatched.push(job.clone());
            continue;
        }
        let of = keys.len();
        for key in keys {
            by_session.entry(key).or_default().push(RemoteSlice {
                job: job.clone(),
                of,
                mem_mb: load.mem_mb.map(|m| m / n / of as f64),
                cpu_pct: load.cpu_pct.map(|c| c / n / of as f64),
            });
        }
    }
    (by_session, unmatched)
}
