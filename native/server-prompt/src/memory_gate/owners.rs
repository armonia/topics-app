//! `services/memory-owners.ts` and `services/memory-owners-probe.ts`: who holds
//! the memory outside Topics.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, MutexGuard, TryLockError};

use serde::{Deserialize, Serialize};

use crate::ports::MemoryOwnersPorts;

use super::util::{captures, descending, locale_compare, re, sort_js, SPACE};

pub const PS_BIN: &str = "/bin/ps";
pub const OWNERS_STALE_MS: i64 = 180_000;
pub const OUR_APP_MARKERS: [&str; 2] = ["/Topics.app/", "/Topics Host.app/"];
pub const OWNER_FLOOR_GB: f64 = 0.5;
pub const OWNER_TOP_N: usize = 3;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PsMemRow {
    pub pid: i64,
    pub ppid: i64,
    #[serde(rename = "rssKB")]
    pub rss_kb: f64,
    #[serde(rename = "footprintKB", default, skip_serializing_if = "Option::is_none")]
    pub footprint_kb: Option<f64>,
    pub command: String,
}

pub fn row_gb(row: &PsMemRow) -> f64 {
    row.footprint_kb.unwrap_or(row.rss_kb) / 1e6
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MemoryFamily {
    pub name: String,
    pub gb: f64,
    pub procs: u64,
}

const INTERPRETERS: [&str; 10] = ["node", "bun", "deno", "python", "python3", "ruby", "perl", "php", "java", "electron"];
const GENERIC_ENTRY: [&str; 3] = ["index", "main", "cli"];
const BUILD_DIRS: [&str; 10] = ["dist", "build", "lib", "bin", ".bin", "src", "out", "esm", "cjs", "node_modules"];
const GENERIC_DIRS: [&str; 17] = [
    "bin", ".bin", "sbin", "libexec", "Contents", "MacOS", "Resources", "Helpers", "Frameworks", "Versions", "A", "usr",
    "opt", "local", "Users", "Applications", "System",
];

fn base(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn words(command: &str) -> impl Iterator<Item = &str> {
    command.split(crate::jsx::is_space).filter(|w| !w.is_empty())
}

/// The name a person would recognise for the process behind `command`.
pub fn app_family_name(command: &str) -> String {
    if let Some(bundle) = captures(r"/([^/]+)\.app/", command) {
        return bundle[1].to_string();
    }
    if let Some(xpc) = captures(r"/([^/]+)\.xpc/", command) {
        let last = xpc[1].rsplit('.').next().unwrap_or("");
        return if last.is_empty() { xpc[1].to_string() } else { last.to_string() };
    }
    let tokens: Vec<&str> = words(command).collect();
    let argv0 = base(tokens.first().copied().unwrap_or(""));
    if !INTERPRETERS.contains(&argv0) {
        return if argv0.is_empty() { "?".into() } else { argv0.to_string() };
    }
    let Some(script) = tokens.iter().skip(1).find(|t| t.contains('/') && !t.starts_with('-')) else { return argv0.to_string() };
    let file = base(script);
    let file = match re(r"\.(m|c)?[jt]s$") {
        Some(extension) => extension.replace(file, "").into_owned(),
        None => file.to_string(),
    };
    if !GENERIC_ENTRY.contains(&file.as_str()) {
        return file;
    }
    let parts: Vec<&str> = script.split('/').collect();
    let dirs = &parts[..parts.len().saturating_sub(1)];
    dirs.iter().rev().find(|d| !d.is_empty() && !BUILD_DIRS.contains(d)).map(|d| d.to_string()).unwrap_or(file)
}

/// The rows of `ps -Ao pid=,ppid=,rss=,command=`.
pub fn parse_ps_mem_rows(text: &str) -> Vec<PsMemRow> {
    let pattern = format!(r"^[{SPACE}]*([0-9]+)[{SPACE}]+([0-9]+)[{SPACE}]+([0-9]+)[{SPACE}]+([^{SPACE}][^\n\r\u{{2028}}\u{{2029}}]*)$");
    let Some(pattern) = re(&pattern) else { return Vec::new() };
    text.split('\n')
        .filter_map(|line| {
            let m = pattern.captures(line)?;
            Some(PsMemRow {
                pid: m[1].parse().ok()?,
                ppid: m[2].parse().ok()?,
                rss_kb: m[3].parse().ok()?,
                footprint_kb: None,
                command: m[4].trim_end_matches(crate::jsx::is_space).to_string(),
            })
        })
        .collect()
}

pub struct OwnersInput<'a> {
    pub rows: &'a [PsMemRow],
    pub self_pid: i64,
    pub our_markers: &'a [String],
    pub owner_of: &'a dyn Fn(i64) -> Option<i64>,
    pub top: usize,
    pub floor_gb: f64,
}

struct Total {
    family: MemoryFamily,
    installed: bool,
    bundle: bool,
    origin: String,
}

impl Total {
    fn rank(&self) -> u8 {
        match (self.installed, self.bundle) {
            (true, _) => 2,
            (false, true) => 1,
            _ => 0,
        }
    }
}

/// The folders that tell two families of the same name apart.
fn place_parts(origin: &str) -> Vec<String> {
    let arguments = format!(r"[{SPACE}]+-[^\n\r\u{{2028}}\u{{2029}}]*$");
    let no_args = match re(&arguments) {
        Some(pattern) => pattern.replace(origin, "").into_owned(),
        None => origin.to_string(),
    };
    let no_args = crate::jsx::trim(&no_args);
    let binary = if no_args.starts_with('/') { no_args } else { words(no_args).find(|w| w.starts_with('/')).unwrap_or(no_args) };
    let folder = match captures(r"^((?s).*)/[^/]+\.app/", binary).and_then(|c| c.get(1)) {
        Some(before) => before.as_str(),
        None => &binary[..binary.rfind('/').unwrap_or(0)],
    };
    let dirs: Vec<String> = folder.split('/').filter(|d| !d.is_empty()).map(str::to_string).collect();
    let version = re(r"^[0-9]+(?:\.[0-9]+)*$");
    let meaningful: Vec<String> = dirs
        .iter()
        .filter(|d| !GENERIC_DIRS.contains(&d.as_str()) && *d != "Library" && !version.as_ref().is_some_and(|v| v.is_match(d)))
        .cloned()
        .collect();
    if meaningful.is_empty() {
        dirs
    } else {
        meaningful
    }
}

fn place_of(origin: &str, depth: usize) -> String {
    let parts = place_parts(origin);
    let joined = parts[parts.len().saturating_sub(depth.max(1))..].join("/");
    if joined.is_empty() {
        origin.to_string()
    } else {
        joined
    }
}

/// The heaviest families of processes that are not ours.
pub fn memory_owners(input: &OwnersInput) -> Vec<MemoryFamily> {
    let rows = input.rows;
    let by_pid: HashMap<i64, &PsMemRow> = rows.iter().map(|r| (r.pid, r)).collect();
    let mut ours: HashSet<i64> = rows
        .iter()
        .filter(|r| r.pid == input.self_pid || input.our_markers.iter().any(|m| !m.is_empty() && r.command.contains(m.as_str())))
        .map(|r| r.pid)
        .collect();
    let mut grew = true;
    while grew {
        grew = false;
        for r in rows {
            if !ours.contains(&r.pid) && ours.contains(&r.ppid) {
                ours.insert(r.pid);
                grew = true;
            }
        }
    }

    let mut totals: Vec<Total> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    let applications = re(r"^/(?:System/)?Applications/");
    let user_applications = re(r"^/Users/[^/]+/Applications/");
    let in_bundle = re(r"/[^/]+\.app/");
    let matches = |pattern: &Option<regex::Regex>, text: &str| pattern.as_ref().is_some_and(|p| p.is_match(text));
    for r in rows {
        if ours.contains(&r.pid) {
            continue;
        }
        // An XPC service belongs to the app that asked for it.
        let owner_pid = if r.command.contains(".xpc/") { (input.owner_of)(r.pid) } else { None };
        let owner = owner_pid.filter(|p| *p != r.pid).and_then(|p| by_pid.get(&p).copied());
        if owner.is_some_and(|o| ours.contains(&o.pid)) {
            continue;
        }
        let from = owner.unwrap_or(r).command.as_str();
        let name = app_family_name(from);
        let at = *index.entry(name.clone()).or_insert_with(|| {
            totals.push(Total {
                family: MemoryFamily { name, gb: 0.0, procs: 0 },
                installed: false,
                bundle: false,
                origin: from.to_string(),
            });
            totals.len() - 1
        });
        let seen = &mut totals[at];
        seen.family.gb += row_gb(r);
        seen.family.procs += 1;
        let from_bundle = matches(&in_bundle, from);
        if from_bundle && !seen.bundle {
            seen.origin = from.to_string();
        }
        seen.installed |= matches(&applications, from) || matches(&user_applications, from);
        seen.bundle |= from_bundle;
    }

    // Two families with one name: the best one keeps it, the others say where they are.
    let mut groups: Vec<Vec<usize>> = Vec::new();
    let mut group_of: HashMap<String, usize> = HashMap::new();
    for (i, total) in totals.iter().enumerate() {
        let at = *group_of.entry(total.family.name.to_lowercase()).or_insert_with(|| {
            groups.push(Vec::new());
            groups.len() - 1
        });
        groups[at].push(i);
    }
    for family in groups.iter().filter(|g| g.len() >= 2) {
        let best = family.iter().map(|&i| totals[i].rank()).max().unwrap_or(0);
        let mut bare = false;
        let mut losers = Vec::new();
        for &i in family {
            if !bare && totals[i].rank() == best {
                bare = true;
                continue;
            }
            losers.push(i);
        }
        for depth in 1..=4 {
            let places: Vec<String> = losers.iter().map(|&i| place_of(&totals[i].origin, depth).to_lowercase()).collect();
            if places.iter().collect::<HashSet<_>>().len() == places.len() || depth == 4 {
                for (k, &i) in losers.iter().enumerate() {
                    let place = place_of(&totals[i].origin, depth);
                    let procs = if places.iter().filter(|p| **p == places[k]).count() > 1 {
                        format!(", {} processi", totals[i].family.procs) // allow-italian: part of an Italian sentence
                    } else {
                        String::new()
                    };
                    totals[i].family.name = format!("{} (in {place}{procs})", totals[i].family.name);
                }
                break;
            }
        }
    }
    let mut out: Vec<MemoryFamily> = totals.into_iter().map(|t| t.family).filter(|f| f.gb >= input.floor_gb).collect();
    sort_js(&mut out, |a, b| descending(a.gb, b.gb).then_with(|| locale_compare(&a.name, &b.name)));
    out.truncate(input.top);
    out
}

/// The sentence of the resource block, `None` with nothing to name.
pub fn format_memory_owners(families: &[MemoryFamily]) -> Option<String> {
    if families.is_empty() {
        return None;
    }
    let parts: Vec<String> = families.iter().map(|f| format!("{} {} GB", f.name, super::util::fixed1(f.gb))).collect();
    Some(format!("Fuori da Topics la memoria la tengono: {}.", parts.join(", "))) // allow-italian: the owner reads this
}

pub fn memory_owners_log_field(families: &[MemoryFamily]) -> String {
    if families.is_empty() {
        return "-".into();
    }
    let underscore = re(&format!("[{SPACE}]+"));
    families
        .iter()
        .map(|f| {
            let name = match &underscore {
                Some(pattern) => pattern.replace_all(&f.name, "_").into_owned(),
                None => f.name.clone(),
            };
            format!("{name}:{}", super::util::fixed1(f.gb))
        })
        .collect::<Vec<_>>()
        .join(",")
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// The sampler of the owners: one `ps` at a time, the last reading kept for three minutes.
pub struct MemoryOwnersReader<P: MemoryOwnersPorts> {
    pub ports: P,
    self_pid: i64,
    measurable: bool,
    last: Mutex<Option<(i64, Vec<MemoryFamily>)>>,
    in_flight: Mutex<()>,
}

impl<P: MemoryOwnersPorts> MemoryOwnersReader<P> {
    /// `measurable`: false where the footprint cannot be read (everything but macOS).
    pub fn new(ports: P, self_pid: i64, measurable: bool) -> Self {
        Self { ports, self_pid, measurable, last: Mutex::default(), in_flight: Mutex::default() }
    }

    /// Blocking. A call during another one waits for it and reads nothing itself.
    pub fn sample(&self) {
        if !self.measurable {
            return;
        }
        let _running = match self.in_flight.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(TryLockError::WouldBlock) => {
                drop(lock(&self.in_flight));
                return;
            }
        };
        let Some(text) = self.ports.read_ps() else { return };
        let rows: Vec<PsMemRow> = parse_ps_mem_rows(&text)
            .into_iter()
            .map(|mut r| {
                r.footprint_kb = self.ports.proc_footprint_kb(r.pid);
                r
            })
            .collect();
        let families = memory_owners(&OwnersInput {
            rows: &rows,
            self_pid: self.self_pid,
            our_markers: &self.ports.our_markers(),
            owner_of: &|pid| self.ports.responsible_pid(pid),
            top: OWNER_TOP_N,
            floor_gb: OWNER_FLOOR_GB,
        });
        *lock(&self.last) = Some((self.ports.now_ms(), families));
    }

    pub fn latest(&self) -> Vec<MemoryFamily> {
        let now = self.ports.now_ms();
        match lock(&self.last).as_ref() {
            Some((at, families)) if now - at < OWNERS_STALE_MS => families.clone(),
            _ => Vec::new(),
        }
    }
}
