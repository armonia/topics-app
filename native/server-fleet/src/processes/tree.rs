//! `lib/process-tree.ts`: descendants, identities and the kill of a whole tree.

use std::collections::{HashMap, HashSet};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use tokio::io::AsyncReadExt;
use tokio::process::Command;

use super::{js_space, misc, spawn};
use crate::api::processes::{spawn_timeout, SpawnOptions};

/// `PROC_TABLE_DEADLINE_MS`.
pub const PROC_TABLE_DEADLINE: Duration = Duration::from_secs(5);
const PROC_TABLE_TTL: Duration = Duration::from_secs(2);

/// Stdout of `argv`, "" past the deadline; `Err` when it cannot start. A plain
/// child with no group of its own, killed alone.
pub async fn read_proc_table_text(argv: &[String], deadline: Duration) -> Result<String, std::io::Error> {
    let Some((program, args)) = argv.split_first() else { return Err(std::io::ErrorKind::InvalidInput.into()) };
    let mut child = Command::new(program).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true).spawn()?;
    let Some(mut stdout) = child.stdout.take() else { return Ok(String::new()) };
    let mut bytes = Vec::new();
    let read = tokio::time::timeout(deadline, stdout.read_to_end(&mut bytes)).await;
    if read.is_err() {
        let _ = child.start_kill();
        tokio::spawn(async move { child.wait().await });
        return Ok(String::new());
    }
    let _ = tokio::time::timeout(deadline, child.wait()).await;
    Ok(spawn::decode(&bytes))
}

/// Two fields: a number, spaces, and the rest of the trimmed line.
pub(crate) fn number_and_rest(line: &str) -> Option<(u32, &str)> {
    let line = line.trim_matches(js_space);
    let digits = line.find(|c: char| !c.is_ascii_digit())?;
    let rest = &line[digits..];
    let after = rest.trim_start_matches(js_space);
    if after.len() == rest.len() || after.is_empty() {
        return None;
    }
    Some((line[..digits].parse().ok()?, after))
}

/// `ps -axo pid=,ppid=` as parent to children.
pub fn parse_children(text: &str) -> HashMap<u32, Vec<u32>> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for line in text.split('\n') {
        let Some((pid, rest)) = number_and_rest(line) else { continue };
        if !rest.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let Ok(ppid) = rest.parse() else { continue };
        children.entry(ppid).or_default().push(pid);
    }
    children
}

pub fn descendants_in(children: &HashMap<u32, Vec<u32>>, pid: u32) -> HashSet<u32> {
    let mut out = HashSet::from([pid]);
    let mut stack = vec![pid];
    while let Some(parent) = stack.pop() {
        for child in children.get(&parent).map(Vec::as_slice).unwrap_or_default() {
            if out.insert(*child) {
                stack.push(*child);
            }
        }
    }
    out
}

#[derive(Default)]
struct Table {
    /// When the listing that filled it was started.
    taken: Option<Instant>,
    children: HashMap<u32, Vec<u32>>,
}

fn table() -> std::sync::MutexGuard<'static, Table> {
    static TABLE: OnceLock<Mutex<Table>> = OnceLock::new();
    TABLE.get_or_init(Mutex::default).lock().unwrap_or_else(|p| p.into_inner())
}

/// `getDescendantPids`: one `ps` for everybody, at most every 2 s. A `fresh`
/// caller never takes a listing started before it asked.
pub async fn descendant_pids(pid: u32, fresh: bool) -> HashSet<u32> {
    static LOADING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let asked = Instant::now();
    let usable = |table: &Table| match table.taken {
        Some(taken) if fresh => taken >= asked,
        Some(taken) => taken >= asked || (asked.duration_since(taken) < PROC_TABLE_TTL && !table.children.is_empty()),
        None => false,
    };
    {
        let table = table();
        if usable(&table) {
            return descendants_in(&table.children, pid);
        }
    }
    let _one = LOADING.lock().await;
    let waited = usable(&table());
    if !waited {
        misc::record_server_spawn("other", "processTreeSnapshot", None);
        let started = Instant::now();
        let argv = ["ps", "-axo", "pid=,ppid="].map(String::from);
        // A timeout, an empty answer or a failed spawn keep the previous table.
        if let Ok(text) = read_proc_table_text(&argv, PROC_TABLE_DEADLINE).await {
            if !text.is_empty() {
                *table() = Table { taken: Some(started), children: parse_children(&text) };
            }
        }
    }
    descendants_in(&table().children, pid)
}

/// `pid -> lstart`: a reused pid has a different start time.
pub fn parse_start_times(text: &str) -> HashMap<u32, String> {
    text.split('\n').filter_map(number_and_rest).map(|(pid, at)| (pid, at.to_string())).collect()
}

fn pid_list(pids: &[u32]) -> String {
    pids.iter().map(u32::to_string).collect::<Vec<_>>().join(",")
}

/// The marks of the kernel, which no correction of the clock moves; `None` where only `ps` tells.
pub(crate) fn kernel_marks(pids: &[u32]) -> Option<HashMap<u32, String>> {
    cfg!(target_os = "linux").then(|| pids.iter().filter_map(|pid| Some((*pid, crate::chat_procs::started_of(*pid)?))).collect())
}

/// `getPidStartTimes`. Empty on failure, so that the delayed SIGKILL is skipped.
pub async fn pid_start_times(pids: &[u32]) -> HashMap<u32, String> {
    if pids.is_empty() {
        return HashMap::new();
    }
    if let Some(marks) = kernel_marks(pids) {
        return marks;
    }
    let argv: Vec<String> = vec!["ps".into(), "-o".into(), "pid=,lstart=".into(), "-p".into(), pid_list(pids)];
    let result = spawn::run_bounded(&argv, SpawnOptions { timeout: spawn_timeout::QUERY, ..Default::default() }).await;
    parse_start_times(&result.stdout)
}

/// What runs under each of `roots`, pid to start mark, in one reading (`forced_stop.rs`).
/// `None`: nobody answered in time, or this system has no such reading.
pub async fn started_under(roots: &[u32]) -> Option<HashMap<u32, HashMap<u32, String>>> {
    #[cfg(unix)]
    return crate::forced_stop::started_under(roots).await;
    #[cfg(not(unix))]
    {
        let _ = roots;
        None
    }
}

/// Stops a process, what it started and, with `group`, the group it leads: SIGTERM now, and
/// after the grace SIGKILL to what is left of them (`forced_stop.rs`). Returns once the
/// SIGTERM is out; the delayed half goes on by itself.
pub async fn kill_process_tree(pid: u32, grace: Duration, group: bool) {
    // 1 is init: nothing here has a reason to take it down with its tree.
    if pid <= 1 {
        return;
    }
    #[cfg(unix)]
    {
        let asked = crate::forced_stop::ask(pid, group, grace).await;
        tokio::spawn(asked.force());
    }
    // Windows has no groups and no polite signal: the one process ends at once.
    #[cfg(not(unix))]
    {
        let _ = (grace, group);
        super::sys::signal(i64::from(pid), super::sys::Signal::Term);
    }
}
