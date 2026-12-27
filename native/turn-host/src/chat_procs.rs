//! The processes a chat's commands leave running (`server/lib/chat-processes.ts`).
//!
//! Each command carries a mark in its environment; when it ends, whatever still
//! carries the mark was started by it, however far it detached. A process is
//! named by pid AND start mark, so a reused pid is never mistaken for it. The
//! guard script (`shell/guard.sh`, `started_of`) reads the same start mark.
//! Unix only: elsewhere nothing is found and nothing is stopped.

use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};

/// The variable that marks the processes of one command.
pub const MARK_ENV: &str = "TOPICS_PROC_CALL";
/// Set by the agent on a service meant to outlive its chat.
#[cfg(unix)]
pub const KEEP_ENV: &str = "TOPICS_KEEP";

#[derive(Debug, Clone, PartialEq)]
pub struct ChatProcess {
    pub pid: u32,
    pub started: String,
    pub keep: bool,
}

impl ChatProcess {
    /// The shape the guard reads in `TOPICS_SIGNAL_GUARD_OWNED`.
    pub fn key(&self) -> String {
        format!("{}:{}", self.pid, self.started)
    }
}

pub fn new_mark() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or_default();
    format!("{}.{nanos}.{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed))
}

/// `(parent, start mark)` of a live process; a zombie is not one.
#[cfg(target_os = "linux")]
fn stat(pid: u32) -> Option<(u32, String)> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let fields: Vec<&str> = stat.rsplit_once(") ")?.1.split_whitespace().collect();
    if fields.first() == Some(&"Z") {
        return None;
    }
    let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
    Some((fields.get(1)?.parse().ok()?, format!("{}.{}", boot.trim().split('-').next()?, fields.get(19)?)))
}

#[cfg(all(unix, not(target_os = "linux")))]
fn stat(pid: u32) -> Option<(u32, String)> {
    let out = std::process::Command::new("ps").args(["-o", "ppid=,stat=,lstart=", "-p", &pid.to_string()]).env("LC_ALL", "C").env("TZ", "UTC").output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let mut words = text.split_whitespace();
    let parent = words.next()?.parse().ok()?;
    if words.next()?.starts_with('Z') {
        return None;
    }
    let started: Vec<&str> = words.collect();
    (!started.is_empty()).then(|| (parent, started.join("_")))
}

#[cfg(not(unix))]
fn stat(_: u32) -> Option<(u32, String)> {
    None
}

pub fn started_of(pid: u32) -> Option<String> {
    stat(pid).map(|s| s.1)
}

/// `pid` and every process above it.
pub fn lineage(pid: u32) -> HashSet<u32> {
    let mut chain = HashSet::new();
    let mut next = pid;
    while next > 1 && chain.insert(next) {
        next = stat(next).map_or(0, |s| s.0);
    }
    chain
}

/// Every live process whose environment carries `mark`.
#[cfg(target_os = "linux")]
pub fn scan(mark: &str) -> Vec<ChatProcess> {
    let wanted = format!("{MARK_ENV}={mark}");
    let keep = format!("{KEEP_ENV}=1");
    let Ok(dir) = std::fs::read_dir("/proc") else { return Vec::new() };
    dir.filter_map(|entry| {
        let pid: u32 = entry.ok()?.file_name().to_str()?.parse().ok()?;
        // Another user's environment is not readable: it is not ours anyway.
        let environ = std::fs::read(format!("/proc/{pid}/environ")).ok()?;
        let vars = || environ.split(|b| *b == 0);
        if !vars().any(|v| v == wanted.as_bytes()) {
            return None;
        }
        Some(ChatProcess { pid, started: started_of(pid)?, keep: vars().any(|v| v == keep.as_bytes()) })
    })
    .collect()
}

#[cfg(all(unix, not(target_os = "linux")))]
pub fn scan(mark: &str) -> Vec<ChatProcess> {
    let wanted = format!(" {MARK_ENV}={mark} ");
    let keep = format!(" {KEEP_ENV}=1 ");
    let Ok(out) = std::process::Command::new("ps").args(["-axwwE", "-o", "pid=,command="]).output() else { return Vec::new() };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| {
            let line = format!("{} ", line.trim_start());
            if !line.contains(&wanted) {
                return None;
            }
            let pid: u32 = line.split_whitespace().next()?.parse().ok()?;
            Some(ChatProcess { pid, started: started_of(pid)?, keep: line.contains(&keep) })
        })
        .collect()
}

#[cfg(not(unix))]
pub fn scan(_: &str) -> Vec<ChatProcess> {
    Vec::new()
}

/// What a command left running, without the server, this process or anything above them.
pub fn left_behind(mark: &str, server_pid: u32) -> Vec<ChatProcess> {
    let mut found = scan(mark);
    if !found.is_empty() {
        let mut protected = lineage(std::process::id());
        protected.extend(lineage(server_pid));
        found.retain(|p| !protected.contains(&p.pid));
    }
    found
}

/// `(pid, parent)` of every process.
#[cfg(unix)]
fn table() -> Vec<(u32, u32)> {
    let Ok(out) = std::process::Command::new("ps").args(["-axo", "pid=,ppid="]).output() else { return Vec::new() };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            Some((words.next()?.parse().ok()?, words.next()?.parse().ok()?))
        })
        .collect()
}

/// Stops the recorded processes and their descendants: TERM, then KILL for
/// what is still the same process after `grace`. A kept one and what is under it
/// stays, and so do the server, this process and everything above them. Blocking.
#[cfg(unix)]
#[allow(dead_code)] // the turn host records, the server stops
pub fn stop(recorded: &[ChatProcess], server_pid: u32, grace: std::time::Duration) {
    let mut protected = lineage(std::process::id());
    protected.extend(lineage(server_pid));
    let alive = |p: &&ChatProcess| started_of(p.pid).as_deref() == Some(p.started.as_str());
    let kept: HashSet<u32> = recorded.iter().filter(|p| p.keep).filter(alive).map(|p| p.pid).collect();
    let mut queue: Vec<u32> = recorded.iter().filter(|p| !p.keep).filter(alive).map(|p| p.pid).collect();
    let processes = table();
    let mut targets: std::collections::HashMap<u32, String> = Default::default();
    while let Some(pid) = queue.pop() {
        if pid <= 1 || protected.contains(&pid) || kept.contains(&pid) || targets.contains_key(&pid) {
            continue;
        }
        let Some(started) = started_of(pid) else { continue };
        targets.insert(pid, started);
        queue.extend(processes.iter().filter(|(_, parent)| *parent == pid).map(|(child, _)| *child));
    }
    let same = || -> Vec<u32> { targets.iter().filter(|(pid, at)| started_of(**pid).as_ref() == Some(*at)).map(|(pid, _)| *pid).collect() };
    let signal = |pid: u32, signal: i32| {
        // SAFETY: a plain signal to a positive pid.
        unsafe { libc::kill(pid as libc::pid_t, signal) };
    };
    for pid in same() {
        signal(pid, libc::SIGTERM);
    }
    let until = std::time::Instant::now() + grace;
    while std::time::Instant::now() < until && !same().is_empty() {
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    for pid in same() {
        signal(pid, libc::SIGKILL);
    }
}

#[cfg(not(unix))]
#[allow(dead_code)]
pub fn stop(_: &[ChatProcess], _: u32, _: std::time::Duration) {}
