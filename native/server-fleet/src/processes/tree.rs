//! `lib/process-tree.ts`: descendants, identities and the kill of a whole tree.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use tokio::io::AsyncReadExt;
use tokio::process::Command;

use super::sys::{self, Signal};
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

/// `KillTreeDeps`. `signal` takes a negative pid for a group.
pub trait KillTree: Send + Sync + 'static {
    fn descendants(&self, pid: u32) -> impl Future<Output = Option<Vec<u32>>> + Send;
    fn start_times(&self, pids: &[u32]) -> impl Future<Output = HashMap<u32, String>> + Send;
    fn signal(&self, pid: i64, signal: Signal);
}

/// The primitives of the real machine.
pub struct Machine;

impl KillTree for Machine {
    async fn descendants(&self, pid: u32) -> Option<Vec<u32>> {
        let mut pids: Vec<u32> = descendant_pids(pid, true).await.into_iter().collect();
        pids.sort_unstable();
        Some(pids)
    }

    async fn start_times(&self, pids: &[u32]) -> HashMap<u32, String> {
        pid_start_times(pids).await
    }

    fn signal(&self, pid: i64, signal: Signal) {
        sys::signal(pid, signal);
    }
}

/// `killProcessTreeWith`: SIGTERM to the tree, and after the grace SIGKILL to
/// whoever is still the same incarnation. Returns once the SIGTERM is out; the
/// delayed pass is the returned task, which nobody has to await.
pub async fn kill_process_tree_with<D: KillTree>(pid: u32, grace: Duration, deps: D, group: bool) -> Option<tokio::task::JoinHandle<()>> {
    // 1 is init: nothing here has a reason to take it down with its tree.
    if pid == 0 {
        return None;
    }
    let mut pids = deps.descendants(pid).await.unwrap_or_else(|| vec![pid]);
    if !pids.contains(&pid) {
        pids.push(pid);
    }
    // Read before the signal: after the grace the number alone may be somebody else's.
    let identity = deps.start_times(&pids).await;
    for p in &pids {
        deps.signal(i64::from(*p), Signal::Term);
    }
    if group {
        deps.signal(-i64::from(pid), Signal::Term);
    }
    Some(tokio::spawn(async move {
        tokio::time::sleep(grace).await;
        let still = deps.start_times(&pids).await;
        for p in &pids {
            if identity.get(p).is_some_and(|then| still.get(p) == Some(then)) {
                deps.signal(i64::from(*p), Signal::Kill);
            }
        }
        // Skip the group only when the leader's pid now belongs to another
        // process: a leader gone with members left is the orphan case.
        let recycled = identity.get(&pid).is_some_and(|then| still.get(&pid).is_some_and(|now| now != then));
        if group && !recycled {
            deps.signal(-i64::from(pid), Signal::Kill);
        }
    }))
}

/// `killProcessTree`.
pub async fn kill_process_tree(pid: u32, grace: Duration, group: bool) {
    kill_process_tree_with(pid, grace, Machine, group).await;
}
