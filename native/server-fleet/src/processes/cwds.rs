//! WHERE EVERY PROCESS OF THE MACHINE WORKS, in one read (`lib/process-cwds.ts`).
//!
//! [`Unread`] is a list that could not be read, or is known to be partial, and
//! who made it so. It is never "nobody": the caller deletes folders.
//!
//!   macOS    one `lsof -d cwd`, checked against `ps`: a live process of ours
//!            that lsof did not name makes the answer partial.
//!   Linux    `/proc/<pid>/cwd`; one of ours refused at every look makes it partial.
//!   Windows  no system call gives another process's directory: always unread.
//!
//! LIMIT: without root the system hides the directory of other users' processes.
//! They are always there, so they cannot count as "partial".

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::api::processes::SpawnOptions;
use crate::ports::nodes::Runner;

const DEADLINE: Duration = Duration::from_secs(20);
const LSOF: &[&str] = &["/usr/sbin/lsof", "-w", "-n", "-P", "+c", "0", "-d", "cwd", "-Fpcn"];
const PS: &[&str] = &["/bin/ps", "-axo", "pid=,uid=,stat=,ucomm="];
/// The same process must be refused this many times, a pause apart, to be a hole.
const LOOKS: usize = 3;
const MAX_LOOKS: usize = 9;
const LOOK_PAUSE: Duration = Duration::from_millis(100);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessCwd {
    pub command: String,
    pub cwd: String,
}

/// `unread` names the culprit for a person; `detail` is for the log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unread {
    pub unread: String,
    pub detail: Option<String>,
}

fn unread(who: impl Into<String>) -> Unread {
    Unread { unread: who.into(), detail: None }
}

pub type ProcessRead = Result<Vec<ProcessCwd>, Unread>;

/// lsof escapes what its locale cannot print: under launchd an accented letter
/// comes out as `\xc3\xa8`.
pub fn decode_lsof_name(name: &str) -> String {
    let bytes = name.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let rest = &bytes[at..];
        let hex = (rest.len() >= 4 && rest[0] == b'\\' && rest[1].eq_ignore_ascii_case(&b'x') && rest[2..4].iter().all(u8::is_ascii_hexdigit))
            .then(|| std::str::from_utf8(&rest[2..4]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()))
            .flatten();
        if let Some(byte) = hex {
            out.push(byte);
            at += 4;
        } else {
            out.push(rest[0]);
            at += if rest.starts_with(b"\\\\") { 2 } else { 1 };
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `lsof -Fpcn` as pid -> process; a process whose directory has no path is not in it.
fn parse_lsof_cwds(text: &str) -> BTreeMap<i64, ProcessCwd> {
    let mut out = BTreeMap::new();
    let (mut pid, mut command) = (0i64, String::new());
    for line in text.split('\n') {
        if let Some(value) = line.strip_prefix('p') {
            pid = value.parse().unwrap_or(0);
            command.clear();
        } else if let Some(value) = line.strip_prefix('c') {
            command = decode_lsof_name(value);
        } else if line.starts_with("n/") && pid > 0 {
            out.insert(pid, ProcessCwd { command: command.clone(), cwd: decode_lsof_name(&line[1..]) });
        }
    }
    out
}

/// The living processes of `uid` (0 = everybody's) in a `ps` listing, with
/// their names; a zombie or an exiting one works nowhere.
fn living_pids(ps: &str, uid: u32) -> HashMap<i64, String> {
    let mut out = HashMap::new();
    for line in ps.split('\n') {
        let mut words = line.split_whitespace();
        let (Some(pid), Some(owner), Some(state)) = (words.next(), words.next(), words.next()) else { continue };
        let Ok(pid) = pid.parse() else { continue };
        if !state.contains(['Z', 'E']) && (uid == 0 || owner.parse() == Ok(uid)) {
            out.insert(pid, words.collect::<Vec<_>>().join(" "));
        }
    }
    out
}

async fn capture(runner: &impl Runner, argv: &[&str]) -> Option<(String, Option<i32>)> {
    let argv = argv.iter().map(|a| a.to_string()).collect();
    let r = runner.run(argv, SpawnOptions { timeout: DEADLINE, ..Default::default() }).await;
    (!r.spawn_failed && !r.timed_out).then_some((r.stdout, r.exit_code))
}

async fn read_with_lsof(runner: &impl Runner, uid: u32) -> ProcessRead {
    let before = capture(runner, PS).await;
    let list = capture(runner, LSOF).await;
    let after = capture(runner, PS).await;
    let (Some((before, Some(0))), Some((after, Some(0)))) = (before, after) else { return Err(unread("ps")) };
    // lsof exits 1 with a good answer when it could not look into some process: the count below judges it.
    let Some((list, Some(0 | 1))) = list else { return Err(unread("lsof")) };
    let found = parse_lsof_cwds(&list);
    let still = living_pids(&after, uid);
    // Alive on both sides of the read and not in it: the read is partial.
    let lived: BTreeMap<i64, String> = living_pids(&before, uid).into_iter().filter(|(pid, _)| still.contains_key(pid)).collect();
    if lived.is_empty() {
        return Err(unread("ps"));
    }
    match lived.iter().find(|(pid, _)| !found.contains_key(pid)) {
        None => Ok(found.into_values().collect()),
        Some((pid, name)) => Err(Unread { unread: if name.is_empty() { "lsof".into() } else { name.clone() }, detail: Some(format!("pid {pid} not named by lsof")) }),
    }
}

/// A process of ours whose directory the system refused; `start` tells it from
/// a later one with the same pid.
struct Refused {
    pid: String,
    start: String,
    comm: String,
    code: &'static str,
    status: String,
}

enum Look {
    Seen(ProcessCwd),
    Refused(Refused),
    /// Ended, a zombie, or not ours to see.
    Nobody,
}

fn field<'a>(status: &'a str, name: &str) -> &'a str {
    status.lines().find_map(|l| l.strip_prefix(name)?.strip_prefix(':')).map_or("?", str::trim_start)
}

/// The errno name of the codes a `readlink` of `/proc` gives.
fn code_of(error: &std::io::Error) -> &'static str {
    #[cfg(unix)]
    match error.raw_os_error() {
        Some(libc::EACCES) => return "EACCES",
        Some(libc::EPERM) => return "EPERM",
        Some(libc::EINVAL) => return "EINVAL",
        Some(libc::ENOENT) => return "ENOENT",
        Some(libc::ESRCH) => return "ESRCH",
        _ => {}
    }
    match error.kind() {
        std::io::ErrorKind::NotFound => "ENOENT",
        _ => "?",
    }
}

fn owner_of(path: &Path) -> Option<u32> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        std::fs::symlink_metadata(path).ok().map(|m| m.uid())
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        None
    }
}

fn look(proc: &Path, pid: &str, uid: u32) -> Look {
    let dir = proc.join(pid);
    let text = |name: &str| std::fs::read(dir.join(name)).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    match std::fs::read_link(dir.join("cwd")) {
        Ok(cwd) => Look::Seen(ProcessCwd { cwd: cwd.to_string_lossy().into_owned(), command: text("comm").trim().to_string() }),
        Err(error) => {
            let code = code_of(&error);
            // A process that hides from its own user (`sd-pam`, `ssh-agent`) is always there.
            // Its links belong to root, while `/proc/<pid>` keeps saying the user: ask the link.
            if matches!(code, "ENOENT" | "ESRCH") || (uid != 0 && owner_of(&dir.join("cwd")) != Some(uid)) {
                return Look::Nobody;
            }
            let (comm, stat, status) = (text("comm"), text("stat"), text("status"));
            let comm = match comm.trim() {
                "" => "senza nome".to_string(),
                name => name.to_string(),
            };
            let after = stat.rfind(')').and_then(|at| stat.get(at + 2..)).unwrap_or("");
            let start = after.split(' ').nth(19).unwrap_or("?").to_string();
            Look::Refused(Refused { pid: pid.to_string(), start, comm, code, status })
        }
    }
}

/// The user's own `systemd --user` holds a privilege we lack (CAP_WAKE_ALARM),
/// so its directory is refused as long as the session lasts. Only that process:
/// any other with more privileges than ours may well work in a folder.
fn is_session_manager(p: &Refused, reader: &str) -> bool {
    if p.comm != "systemd" || field(&p.status, "PPid") != "1" {
        return false;
    }
    let caps = |status: &str| u128::from_str_radix(field(status, "CapPrm").trim(), 16).ok();
    matches!((caps(&p.status), caps(reader)), (Some(theirs), Some(ours)) if theirs & !ours != 0)
}

async fn read_proc<F: Future<Output = ()>>(proc: &Path, uid: u32, pause: &mut impl FnMut() -> F) -> ProcessRead {
    let entries = std::fs::read_dir(proc).map_err(|e| unread(code_of(&e)))?;
    let pids: Vec<String> = entries.filter_map(|e| e.ok()?.file_name().into_string().ok()).filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())).collect();
    let reader = std::fs::read_to_string(proc.join("self/status")).unwrap_or_default();
    let mut seen = Vec::new();
    let mut waiting: Vec<(Refused, usize)> = Vec::new();
    let sort = |found: Look, before: Option<(&str, usize)>, waiting: &mut Vec<(Refused, usize)>, seen: &mut Vec<ProcessCwd>| match found {
        Look::Nobody => {}
        Look::Seen(process) => seen.push(process),
        Look::Refused(p) if is_session_manager(&p, &reader) => {}
        Look::Refused(p) => {
            // A reused pid starts over.
            let looks = before.filter(|(start, _)| *start == p.start).map_or(1, |(_, looks)| looks + 1);
            waiting.push((p, looks));
        }
    };
    for pid in &pids {
        sort(look(proc, pid, uid), None, &mut waiting, &mut seen);
    }
    for _ in 1..MAX_LOOKS {
        if !waiting.iter().any(|(_, looks)| *looks < LOOKS) {
            break;
        }
        pause().await;
        for (p, looks) in std::mem::take(&mut waiting) {
            sort(look(proc, &p.pid, uid), Some((&p.start, looks)), &mut waiting, &mut seen);
        }
    }
    if let Some((first, _)) = waiting.first() {
        // Never the arguments: they carry secrets.
        let facts = |p: &Refused| ["State", "PPid", "Uid", "CapPrm"].map(|f| format!("{f}={}", field(&p.status, f).split_whitespace().collect::<Vec<_>>().join(" "))).join(" ");
        let each = waiting.iter().map(|(p, looks)| format!("{} {} pid {} start {} looks {looks} {}", p.comm, p.code, p.pid, p.start, facts(p))).collect::<Vec<_>>().join(" | ");
        return Err(Unread { unread: format!("{}: {}", first.comm, first.code), detail: Some(format!("{each}; reader CapPrm={}", field(&reader, "CapPrm"))) });
    }
    if seen.is_empty() {
        return Err(unread(proc.to_string_lossy()));
    }
    Ok(seen)
}

/// The machine to read; `platform` is Node's name of it.
pub struct CwdsFrom {
    pub platform: &'static str,
    pub uid: u32,
    pub proc: PathBuf,
}

impl CwdsFrom {
    pub fn this_machine() -> Self {
        let platform = if cfg!(windows) {
            "win32"
        } else if cfg!(target_os = "macos") {
            "darwin"
        } else {
            "linux"
        };
        #[cfg(unix)]
        // SAFETY: geteuid has no preconditions and cannot fail.
        let uid = unsafe { libc::geteuid() };
        #[cfg(not(unix))]
        let uid = 0;
        Self { platform, uid, proc: PathBuf::from("/proc") }
    }
}

/// `pause` waits between two looks at a refused process.
pub async fn read_process_cwds_from<F: Future<Output = ()>>(from: &CwdsFrom, runner: &impl Runner, mut pause: impl FnMut() -> F) -> ProcessRead {
    if from.platform == "win32" {
        return Err(unread("Windows"));
    }
    let linux = from.platform == "linux";
    let mut tries = 0;
    loop {
        let read = if linux { read_proc(&from.proc, from.uid, &mut pause).await } else { read_with_lsof(runner, from.uid).await };
        tries += 1;
        if let Err(hole) = &read {
            eprintln!("[process-cwds] partial read, {}: {}", hole.unread, hole.detail.as_deref().unwrap_or("no detail"));
            // A process caught between two states makes one lsof partial: a second look tells it from a real hole.
            if !linux && tries < 2 {
                continue;
            }
        }
        return read;
    }
}

pub async fn read_process_cwds(runner: &impl Runner) -> ProcessRead {
    read_process_cwds_from(&CwdsFrom::this_machine(), runner, || tokio::time::sleep(LOOK_PAUSE)).await
}
