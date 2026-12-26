//! `lib/load-top.ts`: who is burning the machine when its load average is high.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use topics_server_core::js::iso_time;

use super::jsish;

pub const LOAD_TOP_THRESHOLD: f64 = 24.0;
pub const LOAD_TOP_INTERVAL_MS: i64 = 5 * 60_000;
pub const LOAD_TOP_GROUPS: usize = 10;
pub const PS_DEADLINE_MS: u64 = 5_000;
pub const PS_TABLE_ARGV: [&str; 3] = ["ps", "-axo", "pid=,ppid=,pcpu=,command="];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CpuRow {
    pub pid: i64,
    pub ppid: i64,
    pub cpu: f64,
    pub command: String,
}

pub fn parse_ps(text: &str) -> Vec<CpuRow> {
    static RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^([0-9]+)\s+([0-9]+)\s+([0-9.]+)\s+([^\r\n\u{2028}\u{2029}]+)$").expect("static pattern"));
    text.split('\n')
        .filter_map(|line| {
            let m = RE.captures(jsish::trim(line))?;
            Some(CpuRow { pid: m[1].parse().ok()?, ppid: m[2].parse().ok()?, cpu: m[3].parse().unwrap_or(f64::NAN), command: m[4].to_string() })
        })
        .collect()
}

fn base_command(command: &str) -> String {
    let program = command.split(' ').next().unwrap_or(command);
    let base = program.rsplit('/').next().unwrap_or("");
    if base.is_empty() { program } else { base }.to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LoadTopGroup {
    pub command: String,
    pub count: usize,
    pub cpu: f64,
    pub owner: String,
}

/// Groups by command and owner, the top ones by CPU then count.
pub fn top_groups(rows: &[CpuRow], server_pid: i64, sessions: &[(String, i64)], limit: usize) -> Vec<LoadTopGroup> {
    let by_pid: HashMap<i64, &CpuRow> = rows.iter().map(|r| (r.pid, r)).collect();
    let session_of: HashMap<i64, &str> = sessions.iter().map(|(key, pid)| (*pid, key.as_str())).collect();
    let owner_of = |row: &CpuRow| -> String {
        let mut current = Some(row);
        let mut hops = 0;
        while let Some(row) = current.filter(|_| hops < 64) {
            if let Some(key) = session_of.get(&row.pid).filter(|k| !k.is_empty()) {
                return format!("session:{key}");
            }
            if row.pid == server_pid {
                return "server".into();
            }
            current = by_pid.get(&row.ppid).copied();
            hops += 1;
        }
        "other".into()
    };
    let mut groups: Vec<LoadTopGroup> = Vec::new();
    let mut index: HashMap<(String, String), usize> = HashMap::new();
    for row in rows {
        let command = base_command(&row.command);
        let owner = owner_of(row);
        let at = *index.entry((owner.clone(), command.clone())).or_insert_with(|| {
            groups.push(LoadTopGroup { command, count: 0, cpu: 0.0, owner });
            groups.len() - 1
        });
        groups[at].count += 1;
        groups[at].cpu += row.cpu;
    }
    groups.sort_by(|a, b| match (b.cpu - a.cpu).partial_cmp(&0.0) {
        Some(std::cmp::Ordering::Equal) | None => b.count.cmp(&a.count),
        Some(order) => order,
    });
    groups.truncate(limit);
    groups
}

pub fn load_top_line(now_ms: i64, load1: f64, groups: &[LoadTopGroup]) -> String {
    let body: Vec<String> = groups
        .iter()
        .map(|g| {
            let cpu = if g.cpu.is_finite() { jsish::to_fixed(g.cpu, 0) } else { "NaN".into() };
            format!("{} x{}:{cpu}%:{}", g.command, g.count, g.owner)
        })
        .collect();
    format!("{} [LOAD-TOP] load1={} {}", iso_time(now_ms), jsish::to_fixed(load1, 2), body.join(" "))
}

/// At most one `[LOAD-TOP]` line per interval, above the threshold.
pub struct LoadTopReporter {
    pub threshold: f64,
    pub interval_ms: i64,
    pub server_pid: i64,
    last_at: Option<i64>,
}

impl LoadTopReporter {
    pub fn new(server_pid: i64) -> Self {
        LoadTopReporter { threshold: LOAD_TOP_THRESHOLD, interval_ms: LOAD_TOP_INTERVAL_MS, server_pid, last_at: None }
    }

    /// Called on every stall line. `read_ps` runs only when a line is due.
    pub fn report(&mut self, load1: f64, now: i64, read_ps: &mut dyn FnMut() -> Option<String>, sessions: &[(String, i64)]) -> Option<String> {
        if !(load1 > self.threshold) || self.last_at.is_some_and(|last| now - last < self.interval_ms) {
            return None;
        }
        self.last_at = Some(now);
        let groups = top_groups(&parse_ps(&read_ps()?), self.server_pid, sessions, LOAD_TOP_GROUPS);
        (!groups.is_empty()).then(|| load_top_line(now, load1, &groups))
    }
}
