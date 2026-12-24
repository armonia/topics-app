//! `lib/run-leftovers.ts`: close the orphans a finished card run left behind.

use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use regex::Regex;
use serde::{Deserialize, Serialize};

use super::jsish;
use super::probes::capture_with_deadline;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Leftover {
    pub pid: i64,
    pub cwd: String,
    pub cmd: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProcEntry {
    pub ppid: i64,
    pub command: String,
}

/// `SPAWN_TIMEOUT.query` of `bounded-spawn.ts`.
const QUERY_TIMEOUT_MS: u64 = 10_000;

fn normalized(path: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    parts
}

/// Is `cwd` the folder or inside it. A first component that starts with `..`
/// (a folder literally named so) reads as outside, as in Bun.
pub fn inside(dir: &str, cwd: &str) -> bool {
    let (dir, cwd) = (normalized(dir), normalized(cwd));
    cwd.len() >= dir.len() && cwd[..dir.len()] == dir[..] && cwd.get(dir.len()).is_none_or(|first| !first.starts_with(".."))
}

/// pid → cwd for every process visible (Linux `/proc`, else one `lsof`).
pub fn read_process_cwds() -> BTreeMap<i64, String> {
    let mut out = BTreeMap::new();
    if cfg!(target_os = "linux") {
        for entry in std::fs::read_dir("/proc").into_iter().flatten().flatten() {
            let name = entry.file_name();
            let Some(pid) = name.to_str().filter(|n| n.chars().all(|c| c.is_ascii_digit())).and_then(|n| n.parse().ok()) else { continue };
            if let Ok(cwd) = std::fs::read_link(entry.path().join("cwd")) {
                out.insert(pid, cwd.to_string_lossy().into_owned());
            }
        }
        return out;
    }
    let text = run_text(&["lsof", "-a", "-d", "cwd", "-Fpn"]).unwrap_or_default();
    let mut pid = 0;
    for line in text.split('\n') {
        if let Some(rest) = line.strip_prefix('p') {
            pid = jsish::trim(rest).parse().unwrap_or(0);
        } else if let Some(name) = line.strip_prefix('n') {
            if pid != 0 {
                out.insert(pid, name.to_string());
            }
        }
    }
    out
}

fn run_text(argv: &[&str]) -> Option<String> {
    capture_with_deadline(argv, QUERY_TIMEOUT_MS, &[]).map(|c| c.text)
}

fn command_of(pid: i64) -> String {
    let text = run_text(&["ps", "-o", "comm=", "-p", &pid.to_string()]).unwrap_or_default();
    let name = jsish::trim(&text).rsplit('/').next().unwrap_or("");
    if name.is_empty() { "?" } else { name }.to_string()
}

pub fn parse_parent_table(text: &str) -> BTreeMap<i64, ProcEntry> {
    let line_re = Regex::new(r"^\s*([0-9]+)\s+([0-9]+)\s+([^\r\n\u{2028}\u{2029}]*)$").expect("static pattern");
    text.split('\n')
        .filter_map(|line| {
            let m = line_re.captures(line)?;
            Some((m[1].parse().ok()?, ProcEntry { ppid: m[2].parse().ok()?, command: m[3].to_string() }))
        })
        .collect()
}

pub fn read_process_table() -> BTreeMap<i64, ProcEntry> {
    parse_parent_table(&run_text(&["ps", "-axo", "pid=,ppid=,command="]).unwrap_or_default())
}

pub trait SweepDeps {
    fn table(&mut self) -> BTreeMap<i64, ProcEntry>;
    fn cwds(&mut self) -> BTreeMap<i64, String>;
    /// `killProcessTree`: the descendants too, then SIGKILL after the grace.
    fn kill(&mut self, pid: i64);
    fn describe(&mut self, pid: i64) -> String;
}

/// The system readings; `kill` is the process tree of the card that owns it.
pub struct SystemSweep<'a>(pub &'a dyn super::ports::ProcessTreePort);

impl SweepDeps for SystemSweep<'_> {
    fn table(&mut self) -> BTreeMap<i64, ProcEntry> {
        read_process_table()
    }
    fn cwds(&mut self) -> BTreeMap<i64, String> {
        read_process_cwds()
    }
    fn kill(&mut self, pid: i64) {
        self.0.kill_process_tree(pid);
    }
    fn describe(&mut self, pid: i64) -> String {
        command_of(pid)
    }
}

/// Returns the processes it signalled. `own` is this server and its parent.
pub fn sweep_run_leftovers(worktree_path: &str, spare: &[i64], own: &[i64], deps: &mut dyn SweepDeps) -> Vec<Leftover> {
    if worktree_path.is_empty() || !Path::new(worktree_path).is_absolute() {
        return Vec::new();
    }
    let root = std::fs::canonicalize(worktree_path).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| worktree_path.to_string());
    let mut protected: HashSet<i64> = own.iter().chain(spare).copied().filter(|p| *p != 0).collect();
    let table = deps.table();
    // Without a process table an orphan cannot be told from a live check.
    if table.is_empty() {
        return Vec::new();
    }
    protected.extend(table.iter().filter(|(_, e)| e.command.contains("pty-bridge")).map(|(pid, _)| *pid));
    let cwds = deps.cwds();
    let here = |pid: i64| cwds.get(&pid).is_some_and(|c| !c.is_empty() && (inside(&root, c) || inside(worktree_path, c)));
    let mut found = Vec::new();
    for (&pid, cwd) in &cwds {
        if !here(pid) {
            continue;
        }
        let (mut orphan_rooted, mut shielded) = (false, false);
        let mut next = pid;
        for _ in 0..64 {
            if next <= 1 {
                break;
            }
            if protected.contains(&next) {
                shielded = true;
                break;
            }
            let Some(entry) = table.get(&next) else { break };
            if entry.ppid <= 1 && here(next) {
                orphan_rooted = true;
            }
            next = entry.ppid;
        }
        if !shielded && orphan_rooted {
            found.push(Leftover { pid, cwd: cwd.clone(), cmd: deps.describe(pid) });
        }
    }
    for leftover in &found {
        deps.kill(leftover.pid);
    }
    found
}

/// One line for the card thread: how many and which.
pub fn describe_leftovers(found: &[Leftover]) -> String {
    let mut by: Vec<(&str, usize)> = Vec::new();
    for f in found {
        match by.iter_mut().find(|(c, _)| *c == f.cmd) {
            Some(entry) => entry.1 += 1,
            None => by.push((&f.cmd, 1)),
        }
    }
    let which: Vec<String> = by.iter().map(|(c, n)| if *n > 1 { format!("{c} x{n}") } else { c.to_string() }).collect();
    format!("Fine corsa: chiusi {} processi rimasti nel worktree ({}).", found.len(), which.join(", ")) // allow-italian: card thread text, as in Bun
}
