//! `terminal-kill.ts`, `spawn-metrics.ts`, `kill-agent-tree.ts`, `fleet-nice-sweep.ts`.

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{Map, Value};
use topics_server_core::js;

use super::{js_space, tree};
use crate::ports::processes::{AgentSessions, Capture, Priority};

/// `TERMINAL_KILL_REASONS`.
pub const TERMINAL_KILL_REASONS: [&str; 12] = [
    "orphan-cleanup",
    "subagent-stop",
    "subagent-cascade",
    "user-close",
    "retirement-sweep",
    "park",
    "test-orphan-fixture",
    "test-park-fixture",
    "reload",
    "bridge-recycle",
    "bridge-shutdown",
    "probe-cleanup",
];

/// `formatTerminalKillLog`.
pub fn format_terminal_kill_log(session_id: &str, reason: &str, caller: &str, detail: Option<&str>) -> String {
    let short: Vec<u16> = session_id.encode_utf16().take(8).collect();
    let detail = detail.filter(|d| !d.is_empty()).map(|d| format!(" detail={}", js::stringify(&Value::from(d)))).unwrap_or_default();
    format!("[Terminal] kill {} reason={reason} caller={caller}{detail}", String::from_utf16_lossy(&short))
}

/// `recordedExitCode`: a park is the server's own kill and records nothing.
pub fn recorded_exit_code(raw: &Value, killed_by_park: bool) -> Option<f64> {
    if killed_by_park {
        return None;
    }
    raw.as_f64()
}

const WINDOW_MS: i64 = 15 * 60_000;
const KINDS: [&str; 5] = ["gitStatus", "gitFetch", "lsof", "vmStat", "other"];

static EVENTS: Mutex<Vec<(i64, String, String)>> = Mutex::new(Vec::new());

fn events() -> std::sync::MutexGuard<'static, Vec<(i64, String, String)>> {
    EVENTS.lock().unwrap_or_else(|p| p.into_inner())
}

/// `recordServerSpawn`; `kind` is one of `gitStatus`, `gitFetch`, `lsof`,
/// `vmStat`, `other`.
pub fn record_server_spawn(kind: &str, cause: &str, now: Option<i64>) {
    let now = now.unwrap_or_else(js::now_ms);
    let mut events = events();
    events.push((now, kind.to_string(), cause.to_string()));
    events.retain(|e| e.0 >= now - WINDOW_MS);
}

/// `serverSpawnCounts`.
pub fn server_spawn_counts(now: Option<i64>) -> Value {
    let now = now.unwrap_or_else(js::now_ms);
    let mut events = events();
    events.retain(|e| e.0 >= now - WINDOW_MS);
    let mut counts: Map<String, Value> = KINDS.iter().map(|k| (k.to_string(), Value::Object(Map::new()))).collect();
    for (_, kind, cause) in events.iter() {
        let Some(Value::Object(causes)) = counts.get_mut(kind) else { continue };
        let next = causes.get(cause).and_then(Value::as_u64).unwrap_or(0) + 1;
        causes.insert(cause.clone(), next.into());
    }
    serde_json::json!({ "windowMinutes": 15, "sampledAt": js::iso_time(now), "counts": counts })
}

/// `killAgentProcessTree`: a frozen process holds a SIGTERM until it is
/// continued, so the freezer lets go first.
pub async fn kill_agent_process_tree(sessions: &impl AgentSessions, session_key: &str) {
    sessions.release_swap_freeze(session_key).await;
    let Some(pid) = sessions.cli_pid(session_key).filter(|p| *p > 0) else { return };
    tree::kill_process_tree(pid, Duration::from_secs(5), false).await;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NiceRow {
    pub pid: u32,
    pub ppid: u32,
    pub nice: i64,
}

/// `ps -axo pid=,ppid=,nice=`; unreadable lines are skipped.
pub fn parse_nice_table(text: &str) -> Vec<NiceRow> {
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    text.split('\n')
        .filter_map(|line| {
            let fields: Vec<&str> = line.split(js_space).filter(|f| !f.is_empty()).collect();
            let [pid, ppid, nice] = fields[..] else { return None };
            if !digits(pid) || !digits(ppid) || !digits(nice.strip_prefix('-').unwrap_or(nice)) {
                return None;
            }
            Some(NiceRow { pid: pid.parse().ok()?, ppid: ppid.parse().ok()?, nice: nice.parse().ok()? })
        })
        .collect()
}

/// `pidsToDemote`: descendants (not the roots) of `roots` under the agent nice.
pub fn pids_to_demote(rows: &[NiceRow], roots: &[u32], keep: &HashSet<u32>, agent_nice: i64) -> Vec<u32> {
    let mut children: HashMap<u32, Vec<&NiceRow>> = HashMap::new();
    for row in rows {
        children.entry(row.ppid).or_default().push(row);
    }
    let mut out = Vec::new();
    let mut seen: HashSet<u32> = roots.iter().copied().collect();
    let mut stack = roots.to_vec();
    while let Some(parent) = stack.pop() {
        for child in children.get(&parent).map(Vec::as_slice).unwrap_or_default() {
            if !seen.insert(child.pid) {
                continue;
            }
            stack.push(child.pid);
            if child.nice < agent_nice && !keep.contains(&child.pid) {
                out.push(child.pid);
            }
        }
    }
    out
}

/// `sweepFleetNice` with `defaultNiceSweepDeps`: one pass over the trees of the
/// agents' CLIs; returns how many processes were demoted.
pub async fn sweep_fleet_nice(cli_pids: &[u32], capture: &impl Capture, priority: &impl Priority) -> usize {
    if cli_pids.is_empty() {
        return 0;
    }
    let argv = ["/bin/ps", "-axo", "pid=,ppid=,nice="];
    let Some(text) = capture.capture(&argv, Duration::from_secs(4), &[("LC_ALL", "C")]).await else { return 0 };
    let keep = HashSet::from([std::process::id()]);
    let pids = pids_to_demote(&parse_nice_table(&text), cli_pids, &keep, priority.agent_nice());
    for pid in &pids {
        priority.lower_priority(*pid);
    }
    pids.len()
}
