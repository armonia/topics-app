//! The processes a chat's commands leave running (`server/lib/chat-processes.ts`).
//!
//! When a command ends, what it left running is whatever is still in its shell's
//! process group, or still carries its mark in the environment (the ones that
//! detached). The group is needed where the environment cannot be read: macOS
//! hides it for the system's own programs (`ssh`, `sleep`, `bash`). A process is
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

/// A live process as ONE reading shows it: its parent and its group are those of the process
/// `started` names, never of another that had or took its pid. A zombie is not one.
#[derive(Debug, Clone, PartialEq)]
pub struct Seen {
    pub parent: u32,
    pub group: u32,
    pub started: String,
}

#[cfg(target_os = "linux")]
fn seen(pid: u32) -> Option<Seen> {
    static BOOT: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let fields: Vec<&str> = stat.rsplit_once(") ")?.1.split_whitespace().collect();
    if fields.first() == Some(&"Z") {
        return None;
    }
    let boot = BOOT.get_or_init(|| Some(std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?.trim().split('-').next()?.to_owned())).as_ref()?;
    Some(Seen { parent: fields.get(1)?.parse().ok()?, group: fields.get(2)?.parse().ok()?, started: format!("{boot}.{}", fields.get(19)?) })
}

/// Every live process, each from one read of the kernel.
#[cfg(target_os = "linux")]
#[allow(dead_code)] // the turn host's
pub fn all_seen() -> std::collections::HashMap<u32, Seen> {
    let pids = std::fs::read_dir("/proc").into_iter().flatten().flatten().filter_map(|e| e.file_name().to_str()?.parse::<u32>().ok());
    pids.filter_map(|pid| Some((pid, seen(pid)?))).collect()
}

/// The columns [`seen_row`] reads.
#[cfg(unix)]
#[allow(dead_code)] // on Linux only the tests ask `ps`
pub const SEEN_COLUMNS: &str = "pid=,ppid=,pgid=,stat=,lstart=";

/// One line of `ps` with [`SEEN_COLUMNS`], in the C locale and in UTC.
#[cfg(unix)]
#[allow(dead_code)] // on Linux only the tests ask `ps`
pub fn seen_row(line: &str) -> Option<(u32, Seen)> {
    let mut words = line.split_whitespace();
    let (pid, parent, group) = (words.next()?.parse().ok()?, words.next()?.parse().ok()?, words.next()?.parse().ok()?);
    let state = words.next()?;
    let started = words.collect::<Vec<_>>().join("_");
    (!state.starts_with('Z') && !started.is_empty()).then_some((pid, Seen { parent, group, started }))
}

#[cfg(all(unix, not(target_os = "linux")))]
fn seen(pid: u32) -> Option<Seen> {
    let out = std::process::Command::new("ps").args(["-o", SEEN_COLUMNS, "-p", &pid.to_string()]).env("LC_ALL", "C").env("TZ", "UTC").output().ok()?;
    seen_row(String::from_utf8_lossy(&out.stdout).lines().next()?).map(|(_, seen)| seen)
}

#[cfg(not(unix))]
fn seen(_: u32) -> Option<Seen> {
    None
}

/// Which process `pid` is: what a reused pid cannot have, and no correction of the clock
/// moves. On Linux never `ps`: its `lstart` follows the boot time, worked out from the clock.
pub fn started_of(pid: u32) -> Option<String> {
    seen(pid).map(|s| s.started)
}

/// `pid` and every process above it.
pub fn lineage(pid: u32) -> HashSet<u32> {
    let mut chain = HashSet::new();
    let mut next = pid;
    while next > 1 && chain.insert(next) {
        next = seen(next).map_or(0, |s| s.parent);
    }
    chain
}

/// How long a process still inside `exec` is waited for.
#[cfg(target_os = "linux")]
const EXEC_WAITS: u32 = 40;

/// A live program, not a zombie nor a kernel thread: its empty environment
/// means it is in the middle of `exec`, or was really started with none.
#[cfg(target_os = "linux")]
fn may_be_in_exec(pid: u32) -> bool {
    const KERNEL_THREAD_FLAG: u64 = 0x0020_0000;
    let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else { return false };
    let Some((_, rest)) = stat.rsplit_once(") ") else { return false };
    let fields: Vec<&str> = rest.split_whitespace().collect();
    fields.first() != Some(&"Z") && fields.get(6).and_then(|f| f.parse::<u64>().ok()).is_some_and(|flags| flags & KERNEL_THREAD_FLAG == 0)
}

/// The environment in ONE read: the kernel answers a whole call from one memory
/// map, while a second call, after an `exec`, would end it halfway.
#[cfg(target_os = "linux")]
fn environment(pid: u32, buffer: &mut [u8]) -> std::io::Result<&[u8]> {
    use std::io::Read;
    let read = std::fs::File::open(format!("/proc/{pid}/environ"))?.read(buffer)?;
    Ok(&buffer[..read])
}

/// The variable every process of a chat inherits, whoever started it.
#[cfg(unix)]
const SESSION_ENV: &str = "TOPICS_SESSION_KEY";

/// Topics' own daemons outlive their parent on purpose and are shared by all chats.
#[cfg(unix)]
const INFRASTRUCTURE: [&str; 3] = ["ai-bridge", "pty-bridge", "turn-host"];

/// A live process that sets the asked variable.
pub struct Carrier {
    pid: u32,
    value: String,
    keep: bool,
}

/// Every live process whose environment sets `name`, with the value it has.
#[cfg(target_os = "linux")]
fn carriers(name: &str) -> Vec<Carrier> {
    let prefix = format!("{name}=");
    let keep = format!("{KEEP_ENV}=1");
    let Ok(dir) = std::fs::read_dir("/proc") else { return Vec::new() };
    let mut pending: Vec<u32> = dir.filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok()).collect();
    let mut found = Vec::new();
    // More than the system lets an environment be.
    let mut buffer = vec![0u8; 1 << 22];
    // A program just launched reads empty until its `exec` ends: asked again.
    for _ in 0..EXEC_WAITS {
        pending.retain(|&pid| {
            // Another user's environment is not readable: it is not ours anyway.
            let Ok(environ) = environment(pid, &mut buffer) else { return false };
            if environ.is_empty() {
                return may_be_in_exec(pid);
            }
            let vars = || environ.split(|b| *b == 0);
            if let Some(value) = vars().find_map(|v| v.strip_prefix(prefix.as_bytes())) {
                found.push(Carrier { pid, value: String::from_utf8_lossy(value).into_owned(), keep: vars().any(|v| v == keep.as_bytes()) });
            }
            false
        });
        if pending.is_empty() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    found
}

#[cfg(all(unix, not(target_os = "linux")))]
fn carriers(name: &str) -> Vec<Carrier> {
    let prefix = format!(" {name}=");
    let keep = format!(" {KEEP_ENV}=1 ");
    let Ok(out) = std::process::Command::new("ps").args(["-axwwE", "-o", "pid=,command="]).output() else { return Vec::new() };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| {
            let line = format!("{} ", line.trim_start());
            let value = line.split_once(&prefix)?.1.split(' ').next()?.to_string();
            Some(Carrier { pid: line.split_whitespace().next()?.parse().ok()?, value, keep: line.contains(&keep) })
        })
        .collect()
}

#[cfg(unix)]
fn with_start(list: impl IntoIterator<Item = Carrier>) -> Vec<ChatProcess> {
    list.into_iter().filter_map(|c| Some(ChatProcess { pid: c.pid, started: started_of(c.pid)?, keep: c.keep })).collect()
}

/// Every live process whose environment carries `mark`.
#[cfg(unix)]
pub fn scan(mark: &str) -> Vec<ChatProcess> {
    with_start(carriers(MARK_ENV).into_iter().filter(|c| c.value == mark))
}

#[cfg(not(unix))]
pub fn scan(_: &str) -> Vec<ChatProcess> {
    Vec::new()
}

/// The working directory of a live process; empty when it cannot be read.
#[cfg(target_os = "linux")]
fn cwd_of(pid: u32) -> String {
    std::fs::read_link(format!("/proc/{pid}/cwd")).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()
}

#[cfg(all(unix, not(target_os = "linux")))]
fn cwd_of(pid: u32) -> String {
    let Ok(out) = std::process::Command::new("/usr/sbin/lsof").args(["-a", "-p", &pid.to_string(), "-d", "cwd", "-Fn"]).output() else { return String::new() };
    String::from_utf8_lossy(&out.stdout).lines().find_map(|line| line.strip_prefix('n')).unwrap_or_default().to_string()
}

/// macOS names its temporary folders both with and without `/private`.
#[cfg(unix)]
fn bare(path: &str) -> &str {
    let path = path.strip_prefix("/private").filter(|rest| rest.starts_with('/')).unwrap_or(path);
    path.trim_end_matches('/')
}

/// Its folder or its configuration is temporary, or in the chat's worktree.
/// Never an installed app, nor a daemon other work may share.
#[cfg(unix)]
#[allow(dead_code)] // the server's, not the turn host's
fn is_test_server(pid: u32, command: &str, worktrees: &[String]) -> bool {
    const CONFIG_FILES: [&str; 11] = [".toml", ".json", ".jsonc", ".yaml", ".yml", ".conf", ".js", ".ts", ".cjs", ".mjs", ".mts"];
    let lower = command.to_lowercase();
    if lower.contains("/applications/") || lower.contains(".app/contents/") || lower.contains("daemon") {
        return false;
    }
    let temp = std::env::temp_dir().to_string_lossy().into_owned();
    let roots: Vec<&str> = ["/tmp", "/var/tmp", "/var/folders", &temp].into_iter().chain(worktrees.iter().map(String::as_str)).map(bare).filter(|r| !r.is_empty()).collect();
    let inside = |path: &str| roots.iter().any(|root| bare(path).strip_prefix(root).is_some_and(|rest| rest.is_empty() || rest.starts_with('/')));
    let config = |word: &str| CONFIG_FILES.iter().any(|end| word.ends_with(end)) && inside(word);
    command.split(|c: char| c.is_whitespace() || c == '=').any(config) || inside(&cwd_of(pid))
}

/// The test servers that name one of these chats and whose parent is gone: the
/// topmost process naming them hangs from init (or the user's systemd), and it
/// passes `is_test_server`. What still hangs from a bridge or from the server
/// is managed, and stays.
#[cfg(unix)]
#[allow(dead_code)] // the server's, not the turn host's
pub fn orphans_of(keys: &HashSet<String>, worktrees: &[String]) -> Vec<ChatProcess> {
    let mut marked: std::collections::HashMap<u32, Carrier> = carriers(SESSION_ENV).into_iter().filter(|c| keys.contains(&c.value)).map(|c| (c.pid, c)).collect();
    if marked.is_empty() {
        return Vec::new();
    }
    let Ok(out) = std::process::Command::new("ps").args(["-axwwo", "pid=,ppid=,command="]).output() else { return Vec::new() };
    let text = String::from_utf8_lossy(&out.stdout);
    let processes: std::collections::HashMap<u32, (u32, &str)> = text
        .lines()
        .filter_map(|line| {
            let (pid, rest) = line.trim_start().split_once(' ')?;
            let (parent, command) = rest.trim_start().split_once(' ')?;
            Some((pid.parse().ok()?, (parent.parse().ok()?, command)))
        })
        .collect();
    // The orphaned process `pid` hangs from, itself included; none when it is managed.
    let orphan_root = |pid: u32| {
        let mut seen = HashSet::new();
        let mut next = pid;
        while seen.insert(next) {
            let &(parent, command) = processes.get(&next)?;
            if INFRASTRUCTURE.iter().any(|name| command.contains(name)) {
                return None;
            }
            if !marked.contains_key(&parent) {
                let gone = parent <= 1 || processes.get(&parent).is_some_and(|p| p.1.contains("systemd --user"));
                return gone.then_some((next, command));
            }
            next = parent;
        }
        None
    };
    let lost: Vec<u32> = marked.keys().copied().filter(|&pid| orphan_root(pid).is_some_and(|(root, command)| is_test_server(root, command, worktrees))).collect();
    with_start(lost.iter().filter_map(|pid| marked.remove(pid)))
}

#[cfg(not(unix))]
#[allow(dead_code)]
pub fn orphans_of(_: &HashSet<String>, _: &[String]) -> Vec<ChatProcess> {
    Vec::new()
}

/// The members of a process group, read from the process table alone.
#[cfg(unix)]
fn group(pgid: u32) -> Vec<u32> {
    let Ok(out) = std::process::Command::new("ps").args(["-axo", "pid=,pgid="]).output() else { return Vec::new() };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            let pid: u32 = words.next()?.parse().ok()?;
            (words.next()?.parse::<u32>().ok()? == pgid).then_some(pid)
        })
        .collect()
}

#[cfg(not(unix))]
fn group(_: u32) -> Vec<u32> {
    Vec::new()
}

/// What a command left running, without the server, this process or anything
/// above them. `shell` leads the command's own group (0: none). `declared`: the
/// command itself says `TOPICS_KEEP=1`, which counts for all it left, since an
/// environment that is hidden, or not yet the program's own, cannot say it.
pub fn left_behind(mark: &str, server_pid: u32, shell: u32, declared: bool) -> Vec<ChatProcess> {
    let mut found = scan(mark);
    if shell > 1 {
        for pid in group(shell) {
            if found.iter().all(|p| p.pid != pid) {
                if let Some(started) = started_of(pid) {
                    found.push(ChatProcess { pid, started, keep: false });
                }
            }
        }
    }
    found.iter_mut().for_each(|p| p.keep |= declared);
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
