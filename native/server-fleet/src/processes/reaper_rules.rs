//! `lib/process-reaper.ts`: who the opt-in reaper may signal, as pure functions.

use std::collections::{HashMap, HashSet};

use serde_json::{json, Map, Value};
use topics_server_core::js;

use super::js_space;

pub const DEFAULT_DEV_SERVER_PATTERNS: [&str; 5] = [
    r"(^|/)(node|bun|deno)(\s|$)",
    r"(^|/)(vite|next|next-server|nuxt|astro|webpack|webpack-dev-server|esbuild|turbo|nodemon|tsx|ts-node)(\s|$)",
    r"\bpython[0-9.]*\s.*-m\s+http\.server\b",
    r"(^|/)(uvicorn|gunicorn|flask)(\s|$)",
    r"\bmanage\.py\s+runserver\b",
];

/// Upper bound of leftovers signalled in one pass.
pub const MAX_LEFTOVERS_PER_PASS: usize = 10;

#[derive(Debug, Clone, PartialEq)]
pub struct Settings {
    pub enabled: bool,
    pub dry_run: bool,
    pub leftover_min_age_minutes: f64,
    pub leftover_max_cpu_percent: f64,
    pub swap_percent: f64,
    pub footprint_mb: f64,
    pub strikes: usize,
    pub dev_server_patterns: Vec<String>,
}

impl Settings {
    pub fn to_json(&self) -> Value {
        json!({
            "enabled": self.enabled,
            "dryRun": self.dry_run,
            "leftoverMinAgeMinutes": self.leftover_min_age_minutes,
            "leftoverMaxCpuPercent": self.leftover_max_cpu_percent,
            "swapPercent": self.swap_percent,
            "footprintMb": self.footprint_mb,
            "strikes": self.strikes,
            "devServerPatterns": self.dev_server_patterns,
        })
    }
}

fn compile(pattern: &str) -> Option<regress::Regex> {
    regress::Regex::with_flags(pattern, "i").ok()
}

/// `parseProcessReaperSettings`: a missing or malformed field takes its default.
pub fn parse_settings(raw: Option<&str>) -> Settings {
    let fields: Map<String, Value> = raw
        .filter(|r| !r.trim_matches(js_space).is_empty())
        .and_then(|r| serde_json::from_str::<Value>(r).ok())
        .and_then(|v| match v {
            Value::Object(map) => Some(map),
            _ => None,
        })
        .unwrap_or_default();
    let flag = |key: &str| fields.get(key) == Some(&Value::Bool(true));
    let number = |key: &str, min: f64, max: f64, fallback: f64| fields.get(key).and_then(Value::as_f64).filter(|v| v.is_finite()).map_or(fallback, |v| v.max(min).min(max));
    let patterns = fields.get("devServerPatterns").and_then(Value::as_array).map(|list| {
        // An invalid expression is dropped, never turned into a match-all.
        list.iter().filter_map(Value::as_str).filter(|p| !p.trim_matches(js_space).is_empty() && compile(p).is_some()).map(str::to_string).collect()
    });
    Settings {
        enabled: flag("enabled"),
        dry_run: flag("dryRun"),
        leftover_min_age_minutes: number("leftoverMinAgeMinutes", 30.0, 30.0 * 24.0 * 60.0, 120.0),
        leftover_max_cpu_percent: number("leftoverMaxCpuPercent", 0.0, 100.0, 1.0),
        swap_percent: number("swapPercent", 50.0, 100.0, 85.0),
        footprint_mb: number("footprintMb", 512.0, 1024.0 * 1024.0, 6144.0),
        strikes: (number("strikes", 1.0, 20.0, 3.0) + 0.5).floor() as usize,
        dev_server_patterns: patterns.unwrap_or_else(|| DEFAULT_DEV_SERVER_PATTERNS.map(String::from).to_vec()),
    }
}

/// `normalizeProcessReaperSetting`: the settings route stores the cleaned form.
pub fn normalize_setting(raw: &str) -> Option<String> {
    matches!(serde_json::from_str::<Value>(raw), Ok(Value::Object(_))).then(|| js::stringify(&parse_settings(Some(raw)).to_json()))
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProcRow {
    pub pid: u32,
    pub ppid: u32,
    pub uid: u32,
    pub elapsed_sec: u64,
    pub cpu_percent: f64,
    pub rss_kb: u64,
    pub command: String,
}

fn digits(s: &str) -> Option<u64> {
    (!s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())).then(|| s.parse().ok()).flatten()
}

/// `ps` elapsed time, `[[dd-]hh:]mm:ss`, in seconds.
pub fn parse_elapsed(text: &str) -> Option<u64> {
    let text = text.trim_matches(js_space);
    let (days, rest) = match text.split_once('-') {
        Some((d, rest)) => (Some(digits(d)?), rest),
        None => (None, text),
    };
    let parts = rest.split(':').map(digits).collect::<Option<Vec<_>>>()?;
    let (hours, minutes, seconds) = match parts[..] {
        [m, s] => (0, m, s),
        [h, m, s] => (h, m, s),
        _ => return None,
    };
    days.unwrap_or(0).checked_mul(86400)?.checked_add(hours.checked_mul(3600)?)?.checked_add(minutes.checked_mul(60)?)?.checked_add(seconds)
}

/// The first `n` whitespace-separated fields and what follows them.
fn fields(line: &str, n: usize) -> Option<(Vec<&str>, &str)> {
    let mut rest = line.trim_matches(js_space);
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        let end = rest.find(js_space)?;
        out.push(&rest[..end]);
        rest = rest[end..].trim_start_matches(js_space);
    }
    (!rest.is_empty()).then_some((out, rest))
}

/// `ps -axo pid=,ppid=,uid=,etime=,pcpu=,rss=,command=`; malformed lines are skipped.
pub fn parse_ps_rows(out: &str) -> Vec<ProcRow> {
    out.split('\n')
        .filter_map(|line| {
            let (f, command) = fields(line, 6)?;
            let cpu = f[4];
            if !cpu.chars().all(|c| c.is_ascii_digit() || c == '.' || c == ',') {
                return None;
            }
            let cpu_percent = cpu.replacen(',', ".", 1).parse::<f64>().ok().filter(|v| v.is_finite())?;
            Some(ProcRow {
                pid: digits(f[0])?.try_into().ok()?,
                ppid: digits(f[1])?.try_into().ok()?,
                uid: digits(f[2])?.try_into().ok()?,
                elapsed_sec: parse_elapsed(f[3])?,
                cpu_percent,
                rss_kb: digits(f[5])?,
                command: command.to_string(),
            })
        })
        .collect()
}

const SYSTEM_PREFIXES: [&str; 7] = ["/System/", "/usr/libexec/", "/usr/sbin/", "/sbin/", "/Library/Apple/", "/usr/lib/systemd/", "/lib/systemd/"];

#[derive(Debug, Clone)]
pub struct Facts {
    pub rows: Vec<ProcRow>,
    pub own_pid: u32,
    pub own_uid: u32,
    /// Roots of every process Topics tracks: PTYs, agent CLIs, commands.
    pub tracked_pids: Vec<u32>,
    pub protected_ports: Vec<u16>,
    /// (pid, port) of the listening sockets.
    pub listeners: Vec<(u32, u16)>,
    pub settings: Settings,
}

#[derive(Debug, Clone, Default)]
pub struct Measured {
    /// Missing is unknown, and kept.
    pub cwd_exists: HashMap<u32, bool>,
    pub established_tcp: HashMap<u32, u64>,
    /// Swap in percent, one per pass, oldest first.
    pub swap_samples: Vec<Option<f64>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Target {
    pub pid: u32,
    pub command: String,
    /// `leftover` or `swap-emergency`.
    pub reason: &'static str,
    pub detail: String,
}

/// Every pid that must never be signalled.
pub fn protected_pids(f: &Facts) -> HashSet<u32> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    let mut parent = HashMap::new();
    for r in &f.rows {
        parent.insert(r.pid, r.ppid);
        children.entry(r.ppid).or_default().push(r.pid);
    }
    let mut out = HashSet::from([0, 1, f.own_pid]);
    let mut cursor = parent.get(&f.own_pid).copied();
    for _ in 0..64 {
        let Some(pid) = cursor.filter(|p| *p > 1) else { break };
        out.insert(pid);
        cursor = parent.get(&pid).copied();
    }
    let mut stack: Vec<u32> = std::iter::once(f.own_pid).chain(f.tracked_pids.iter().copied().filter(|p| *p > 1)).collect();
    let mut seen = HashSet::new();
    while let Some(pid) = stack.pop() {
        if seen.insert(pid) {
            out.insert(pid);
            stack.extend(children.get(&pid).into_iter().flatten());
        }
    }
    let mut ports: HashSet<u16> = f.protected_ports.iter().copied().collect();
    ports.extend(f.listeners.iter().filter(|l| out.contains(&l.0)).map(|l| l.1));
    out.extend(f.listeners.iter().filter(|l| ports.contains(&l.1)).map(|l| l.0));
    out
}

fn eligible(r: &ProcRow, f: &Facts, shield: &HashSet<u32>) -> bool {
    r.pid > 1 && r.uid == f.own_uid && r.uid != 0 && !shield.contains(&r.pid) && !SYSTEM_PREFIXES.iter().any(|p| r.command.starts_with(p))
}

/// Leftovers if their cwd turns out gone: the runner looks up only these.
pub fn leftover_candidates<'a>(f: &'a Facts, shield: &HashSet<u32>) -> Vec<&'a ProcRow> {
    let min_age = f.settings.leftover_min_age_minutes * 60.0;
    f.rows.iter().filter(|r| eligible(r, f, shield) && r.ppid == 1 && r.elapsed_sec as f64 >= min_age && r.cpu_percent <= f.settings.leftover_max_cpu_percent).collect()
}

/// The last `strikes` samples are all measured and all above the threshold.
pub fn swap_emergency(samples: &[Option<f64>], s: &Settings) -> bool {
    samples.len() >= s.strikes && samples[samples.len() - s.strikes..].iter().all(|v| v.is_some_and(|v| v > s.swap_percent))
}

/// The heavy processes rule B may pick from, before connections are counted.
pub fn dev_server_candidates<'a>(f: &'a Facts, shield: &HashSet<u32>) -> Vec<&'a ProcRow> {
    let patterns: Vec<regress::Regex> = f.settings.dev_server_patterns.iter().filter_map(|p| compile(p)).collect();
    let min_kb = f.settings.footprint_mb * 1024.0;
    f.rows.iter().filter(|r| eligible(r, f, shield) && r.rss_kb as f64 >= min_kb && patterns.iter().any(|re| re.find(&r.command).is_some())).collect()
}

/// `planProcessReap`.
pub fn plan(f: &Facts, m: &Measured) -> Vec<Target> {
    if !f.settings.enabled {
        return Vec::new();
    }
    let shield = protected_pids(f);
    let mut out: Vec<Target> = Vec::new();
    for r in leftover_candidates(f, &shield) {
        if out.len() >= MAX_LEFTOVERS_PER_PASS {
            break;
        }
        if m.cwd_exists.get(&r.pid) != Some(&false) {
            continue;
        }
        let detail = format!("orphaned for {} min, cpu {}%, working directory gone", r.elapsed_sec / 60, js::number(r.cpu_percent));
        out.push(Target { pid: r.pid, command: r.command.clone(), reason: "leftover", detail });
    }
    if swap_emergency(&m.swap_samples, &f.settings) {
        let taken: HashSet<u32> = out.iter().map(|t| t.pid).collect();
        let mut heavy: Vec<&ProcRow> = dev_server_candidates(f, &shield).into_iter().filter(|r| !taken.contains(&r.pid) && m.established_tcp.get(&r.pid) == Some(&0)).collect();
        heavy.sort_by_key(|r| std::cmp::Reverse(r.rss_kb));
        if let Some(pick) = heavy.first() {
            let last = m.swap_samples.last().copied().flatten().unwrap_or(0.0);
            let detail = format!(
                "swap {}% for {} passes, rss {} MB, no established TCP connection",
                js::number(topics_server_js::round(last)),
                f.settings.strikes,
                js::number((pick.rss_kb as f64 / 1024.0 + 0.5).floor())
            );
            out.push(Target { pid: pick.pid, command: pick.command.clone(), reason: "swap-emergency", detail });
        }
    }
    out
}
